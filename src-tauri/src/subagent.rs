//! Background subagent workers.
//!
//! Spawns an OS-level process for each subagent goal, captures stdout line by
//! line, pushes progress events into the Tauri event bus, and reports back
//! when the process finishes or times out.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use serde::Serialize;
use tokio::io::AsyncBufReadExt;
use tokio::process::Command;
use tauri::{AppHandle, Emitter};

#[cfg(windows)]
const HIDDEN: u32 = 0x0800_0000;

struct RunningAgent {
    start: Instant,
    description: String,
}

static ACTIVE_SUBAGENTS: OnceLock<Mutex<HashMap<String, RunningAgent>>> = OnceLock::new();

fn active_agents() -> &'static Mutex<HashMap<String, RunningAgent>> {
    ACTIVE_SUBAGENTS.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SubagentStatus {
    pub id: String,
    pub description: String,
    pub status: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SubagentResult {
    pub id: String,
    pub result: String,
    pub duration_seconds: f64,
}

#[tauri::command]
pub async fn spawn_subagent(
    app: AppHandle,
    description: String,
    goal: String,
    timeout_minutes: Option<f64>,
) -> Result<String, String> {
    let id = next_id();
    let timeout_secs = (timeout_minutes.unwrap_or(10.0) * 60.0).ceil() as u64;

    {
        let mut agents = active_agents().lock().map_err(|e| e.to_string())?;
        agents.insert(id.clone(), RunningAgent {
            start: Instant::now(),
            description: description.clone(),
        });
    }

    emit_progress(&app, &id, &description);

    let app_clone = app.clone();
    let desc_clone = description.clone();

    tokio::spawn(run_worker(app_clone, id.clone(), desc_clone, goal, timeout_secs));

    Ok(id)
}

#[tauri::command]
pub async fn stop_subagent(app: AppHandle, id: String) -> Result<bool, String> {
    let mut agents = active_agents().lock().map_err(|e| e.to_string())?;
    if !agents.contains_key(&id) {
        return Err("Unknown subagent.".into());
    }
    agents.remove(&id);
    emit_progress(&app, &id, "Stopped");
    let _ = app.emit(
        "subagent://done",
        SubagentResult {
            id,
            result: "Stopped by user.".to_string(),
            duration_seconds: 0.0,
        },
    );
    Ok(true)
}

#[tauri::command]
pub fn list_subagents() -> Result<Vec<serde_json::Value>, String> {
    let agents = active_agents().lock().map_err(|e| e.to_string())?;
    Ok(agents
        .iter()
        .map(|(id, a)| {
            serde_json::json!({
                "id": id,
                "description": a.description,
                "duration_seconds": a.start.elapsed().as_secs_f64(),
            })
        })
        .collect())
}

async fn run_worker(
    app: AppHandle,
    id: String,
    _description: String,
    goal: String,
    timeout_secs: u64,
) {
    let start = Instant::now();
    emit_progress(&app, &id, "Starting…");

    let tmp = std::env::temp_dir();
    let batch_path = tmp.join(format!("leo_subagent_{id}.bat"));

    // Escape double quotes for safe embedding in .bat content.
    let safe = goal.replace('\\', "\\\\").replace('"', "\"\"").replace('\n', " & ").replace('\r', "");

    let batch_content = format!(
        "@echo off\r\nchcp 65001 >nul\r\n{safe}\r\n"
    );

    if std::fs::write(&batch_path, batch_content).is_err() {
        finish(&app, &id, start, -1, "Failed to write temp batch.");
        cleanup_agent(&id);
        return;
    }

    let mut cmd = Command::new("cmd.exe");
    cmd.arg("/c")
        .arg(&batch_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(HIDDEN);

    let mut proc = match cmd.spawn() {
        Ok(p) => p,
        Err(e) => {
            finish(&app, &id, start, -1, &format!("Could not spawn process: {e}"));
            cleanup_agent(&id);
            return;
        }
    };

    let stdout = proc.stdout.take().expect("stdout handle missing");
    let reader = tokio::io::BufReader::new(stdout);
    let mut stream = reader.lines();

    let mut collected = String::new();
    let mut timed_out = false;

    loop {
        let line_opt = tokio::select! {
            biased;
            _ = tokio::time::sleep(tokio::time::Duration::from_secs(timeout_secs)) => {
                emit_progress(&app, &id, "Timed out");
                let _ = proc.kill().await;
                timed_out = true;
                break;
            }
            next = stream.next_line() => next,
        };

        match line_opt {
            Ok(Some(line)) => {
                let trimmed = line.trim();
                if !trimmed.is_empty() {
                    collected.push_str(trimmed);
                    collected.push('\n');
                    emit_progress(&app, &id, trimmed);
                }
            }
            Ok(None) => break, // EOF
            Err(_) => break,    // read error
        }
    }

    // Collect exit code (process may have already been killed on timeout).
    let rc = if !timed_out {
        proc.wait()
            .await
            .ok()
            .and_then(|s| s.code())
            .unwrap_or(-1)
    } else {
        -1
    };

    if collected.is_empty() && rc == 0 {
        collected = "(completed silently)".to_string();
    } else if collected.is_empty() {
        collected = format!("(exit {})", rc);
    }

    finish(&app, &id, start, rc, &collected);
    cleanup_agent(&id);
}

fn finish(app: &AppHandle, id: &str, start: Instant, _exit_code: i32, result: &str) {
    let dur = start.elapsed().as_secs_f64();
    let short = if result.len() > 4000 {
        format!("{}…", &result[..4000])
    } else {
        result.to_string()
    };
    emit_progress(app, id, "Finished");
    let _ = app.emit(
        "subagent://done",
        SubagentResult {
            id: id.to_string(),
            result: short,
            duration_seconds: dur,
        },
    );
}

fn emit_progress(app: &AppHandle, id: &str, status: &str) {
    let _ = app.emit(
        "subagent://status",
        SubagentStatus {
            id: id.to_string(),
            description: status.to_string(),
            status: status.to_string(),
        },
    );
}

static NEXT_ID: AtomicU64 = AtomicU64::new(0);

fn next_id() -> String {
    let n = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    format!("subagent-{n:04x}")
}

fn cleanup_agent(id: &str) {
    let tmp = std::env::temp_dir();
    let _ = std::fs::remove_file(tmp.join(format!("leo_subagent_{id}.bat")));
}
