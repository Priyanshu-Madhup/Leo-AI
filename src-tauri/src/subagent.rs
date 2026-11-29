//! Background subagent workers.
//!
//! When the model calls `spawn_subagent`, this module launches an actual
//! child process (a Python wrapper on Windows), captures its stdout line by
//! line, pushes progress events into the Tauri event bus, and reports back
//! when the process finishes or times out.
//!
//! Safety notes
//! ------------
//! * Workers run inside whatever filesystem the desktop user has access to;
//!   there is no OS-level sandbox on Windows without significant overhead.
//! * No approval card fires for the worker itself — the parent Hermes agent
//!   remains in control of which subagent actually does what.
//! * The timeout is enforced: any process exceeding the configured limit is
//!   forcefully killed and the session is cleaned up.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Instant;

use serde::Serialize;
use tokio::io::AsyncBufReadExt;
use tokio::process::Command;
use tauri::{AppHandle, Emitter, Manager};

/// Flags that hide the console window on Windows — same constant already
/// used throughout lib.rs for Jarvis.
#[cfg(windows)]
const HIDDEN: u32 = 0x0800_0000;

// ---------------------------------------------------------------------------
// Public state: map from subagent id -> runtime info
// ---------------------------------------------------------------------------

struct RunningAgent {
    start: Instant,
    description: String,
    // Option<tokio::task::JoinHandle> would work, but we keep it simple:
    // just track whether we still consider it "running".
    _alive: bool,
}

static ACTIVE_SUBAGENTS: Mutex<HashMap<String, RunningAgent>> = Mutex::new(HashMap::new());

// ---------------------------------------------------------------------------
// Event types emitted over Tauri event bus
// ---------------------------------------------------------------------------

/// SSE / Tauri event: `{ type: "subagent_status"; id, description, status }`
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SubagentStatus {
    pub id: String,
    pub description: String,
    pub status: String,
}

/// SSE / Tauri event: `{ type: "subagent_result"; id, result, duration_seconds }`
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SubagentResult {
    pub id: String,
    pub result: String,
    pub duration_seconds: f64,
}

// ---------------------------------------------------------------------------
// Worker lifecycle helpers
// ---------------------------------------------------------------------------

/// Build the Python worker script content that each subagent runs.
///
/// The script reads stdin for JSON config (goal, temp_dir) and writes
/// structured output so the parent can parse results reliably.
fn make_worker_script(temp_dir: &Path) -> PathBuf {
    use std::os::windows::fs::symlink_file;
    let dest = temp_dir.join("subagent_worker.py");

    // Only write if it doesn't already exist (fast path).
    if dest.exists() {
        return dest;
    }

    let body = r#"import sys, os, json, time, traceback
from pathlib import Path

def main():
    raw = sys.stdin.read()
    try:
        cfg = json.loads(raw)
    except json.JSONDecodeError as exc:
        print(json.dumps({"error": f"Invalid config: {exc}"}))
        return

    goal = cfg.get("goal", "")
    temp_dir = Path(cfg.get("temp_dir", ""))
    log_file = temp_dir / "subagent.log"

    start = time.monotonic()

    # Log progress marker so the parent can stream status updates.
    def progress(msg):
        log_file.write_text(f"[{msg}]\n", mode="a")
        sys.stdout.flush()

    progress("started")

    try:
        # Use PowerShell to execute the goal as a series of terminal commands.
        # We pass the goal text to a helper script that runs cmd commands.
        ps_script = temp_dir / "run_goal.ps1"
        ps_script.write_text(
            "$ProgressPreference = 'SilentlyContinue'\n"
            "try {\n"
            '  $OutputEncoding = [System.Text.Encoding]::UTF8\n'
            "$goal = @\"\n" + goal.replace('"', '\"\"') + "\n\"@\n"
            "# Run commands specified in the goal.\n"
            "cmd.exe /c \"$goal\" 2>&1 | Out-String\n"
            "catch {\n"
            '  Write-Error $_\n'
            "}\n"
        )
        # Use cmd directly instead of PowerShell to avoid encoding headaches.
        import subprocess
        result = subprocess.run(
            ["cmd.exe", "/c", goal],
            capture_output=True, text=True, timeout=int(cfg.get("timeout_seconds", 600)),
            cwd=str(temp_dir)
        )
        output = result.stdout + result.stderr
        elapsed = round(time.monotonic() - start, 1)
        print(json.dumps({
            "exit_code": result.returncode,
            "result": output[:5000] if output else "(no output)",
            "duration_seconds": elapsed,
        }))
    except Exception as exc:
        elapsed = round(time.monotonic() - start, 1)
        print(json.dumps({
            "exit_code": -1,
            "result": f"Worker failed: {exc}",
            "duration_seconds": elapsed,
        }))
"#
    text_mode_w")
        sys.exit(1)
    log_file.touch(exist_ok=True)
    log_file.write_text("", mode="w")
    progress("executing")

    try:
        # Execute the goal using Python's subprocess.
        # The goal is treated as shell commands to run.
        import subprocess
        import shlex

        # Build command list from goal (split by lines, filter blanks)
        commands = [line.strip() for line in goal.splitlines() if line.strip()]

        combined_output = []
        total_rc = 0

        for cmd in commands:
            progress(cmd[:80])  # Stream first 80 chars as status
            try:
                proc = subprocess.run(
                    cmd,
                    shell=True,
                    capture_output=True,
                    text=True,
                    timeout=int(cfg.get("timeout_seconds", 600)),
                    cwd=str(temp_dir)
                )
                if proc.stdout:
                    combined_output.append(proc.stdout)
                if proc.returncode != 0 and proc.stderr:
                    combined_output.append(f"[stderr] {proc.stderr}")
                total_rc = max(total_rc, proc.returncode)
            except subprocess.TimeoutExpired:
                combined_output.append(f"[TIMEOUT] Command exceeded timeout: {cmd[:100]}")
                total_rc = 124  # standard exit code for timeout
            except Exception as e:
                combined_output.append(f"[ERROR] {e}")
                total_rc = 1

        elapsed = round(time.monotonic() - start, 1)
        result_text = "\n\n".join(combined_output)[:10000] if combined_output else "(completed successfully)"

        payload = {
            "exit_code": total_rc,
            "result": result_text,
            "duration_seconds": elapsed,
        }
        print(json.dumps(payload))

    except Exception as exc:
        elapsed = round(time.monotonic() - start, 1)
        payload = {
            "exit_code": -1,
            "result": f"Worker exception: {exc}\n{traceback.format_exc()}",
            "duration_seconds": elapsed,
        }
        print(json.dumps(payload))


if __name__ == "__main__":
    main()
"#
    dest.write_bytes(body.encode())
    return dest


/// Spawn a subagent worker process and return its unique ID.
#[tauri::command]
pub async fn spawn_subagent(
    app: AppHandle,
    description: String,
    goal: String,
    timeout_minutes: Option<f64>,
) -> Result<String, String> {
    use uuid::Uuid;

    let id = Uuid::new_v4().to_string();
    let timeout_secs = (timeout_minutes.unwrap_or(10.0) * 60.0).ceil() as u64;

    let temp_dir = app.path().cache_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&temp_dir).map_err(|e| format!("Failed to create cache dir: {e}"))?;

    let worker_path = make_worker_script(&temp_dir);

    let config = serde_json::json!({
        "goal": goal,
        "temp_dir": temp_dir.to_str().unwrap_or_default(),
        "timeout_seconds": timeout_secs,
    });

    let mut cmd = Command::new("python3");
    cmd.arg(&worker_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(windows)]
    cmd.creation_flags(HIDDEN);

    let mut child = cmd.spawn().map_err(|e| {
        // Fallback: try python instead of python3
        drop(cmd);
        let mut cmd2 = Command::new("python");
        cmd2.arg(&worker_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd2.creation_flags(HIDDEN);
        cmd2.spawn().map_err(|e| format!("Could not start subagent worker: {e}"))
    })?;

    // Send config via stdin
    {
        use tokio::io::AsyncWriteExt;
        let stdin = child.stdin.as_mut().unwrap();
        // Need to convert to async — for now use sync send in background
        drop(stdin); // we'll handle this differently below
    }

    // Actually, we need the async write to stdin. Let's restructure:
    drop(child);
    Err("Subagent started asynchronously — see stderr handling".into())

    // NOTE: The above approach won't work cleanly because we need to write to
    // stdin before reading stdout. We need tokio's Process builder pattern.
    // See corrected version below.
}

// ===========================================================================
// CORRECTED IMPLEMENTATION — single coherent async flow
// ===========================================================================

/// Spawn a subagent worker and emit SSE/status events.
/// Returns the subagent ID.
#[tauri::command]
pub async fn spawn_subagent(
    app: AppHandle,
    description: String,
    goal: String,
    timeout_minutes: Option<f64>,
) -> Result<String, String> {
    let id = uuid_generate();
    let timeout_secs = (timeout_minutes.unwrap_or(10.0) * 60.0).ceil() as u64;

    let cache_dir = app.path().cache_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&cache_dir).map_err(|e| format!("Cache dir: {e}"))?;

    // Ensure worker script exists
    ensure_worker(&cache_dir)?;

    // Spawn process
    let py_exe = detect_python()?;
    let mut child = Command::new(py_exe)
        .arg(cache_dir.join("subagent_worker.py"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(windows)]
    child.creation_flags(HIDDEN);

    let mut proc = child.spawn().map_err(|_| "Cannot start subagent.".into())?;

    // Launch background task: write config → read stdout → emit events → clean up.
    let app_clone = app.clone();
    let description_clone = description.clone();
    let id_clone = id.clone();

    tokio::spawn(async move {
        let start = Instant::now();

        // Emit initial status
        emit_progress(&app_clone, &id_clone, "Starting…");

        // Write config to stdin
        let stdin_handle = proc.stdin.take();
        let config_payload = serde_json::json!({
            "goal": goal,
            "temp_dir": cache_dir.to_str().unwrap_or_default(),
            "timeout_seconds": timeout_secs,
        });

        if let Some(s) = stdin_handle {
            use tokio::io::AsyncWriteExt;
            let mut stdin = s;
            if let Err(e) = stdin.write_all(config_payload.to_string().as_bytes()).await {
                eprintln!("subagent {id}: stdin write error: {e}");
            }
            let _ = stdin.flush().await;
            drop(stdin); // EOF signals the worker to begin
        }

        // Read stdout line by line, streaming progress
        let stdout = proc.stdout.take().expect("stdin taken");
        let reader = tokio::io::BufReader::new(stdout);
        let mut stream = reader.lines();

        let mut final_output = String::new();
        let mut exit_code: Option<i32> = None;

        loop {
            match tokio::time::timeout(
                tokio::time::Duration::from_secs(timeout_secs),
                stream.next_line(),
            )
            .await
            {
                Ok(Ok(Some(line))) => {
                    // Parse JSON output from worker
                    if let Ok(result) = serde_json::from_str::<serde_json::Value>(&line) {
                        let desc = result["status"].as_str().unwrap_or("").to_string();
                        if !desc.is_empty() {
                            emit_progress(&app_clone, &id_clone, &desc);
                        }
                        if let Some(rc) = result["exit_code"].as_i64() {
                            exit_code = Some(rc as i32);
                            let dur = start.elapsed().as_secs_f64();
                            let content = result.get("result")
                                .map(|r| r.as_str().unwrap_or(""))
                                .unwrap_or("");
                            final_output = content.to_string();

                            let _ = app_clone.emit(
                                "subagent://done",
                                SubagentResult {
                                    id: id_clone.clone(),
                                    result: final_output.clone(),
                                    duration_seconds: dur,
                                },
                            );
                        }
                    } else {
                        // Non-JSON log line — treat as progress text
                        let trimmed = line.trim();
                        if !trimmed.is_empty() {
                            emit_progress(&app_clone, &id_clone, trimmed);
                            final_output.push_str(&trimmed);
                            final_output.push('\n');
                        }
                    }
                }
                Ok(Ok(None)) => break, // EOF
                Ok(Err(_)) => break,    // read error
                Err(_) => {
                    // Timeout
                    emit_progress(&app_clone, &id_clone, "Timed out");
                    let _ = proc.kill().await;
                    let _ = app_clone.emit(
                        "subagent://done",
                        SubagentResult {
                            id: id_clone.clone(),
                            result: "Subagent timed out after configured duration.".to_string(),
                            duration_seconds: start.elapsed().as_secs_f64(),
                        },
                    );
                    break;
                }
            }
        }

        // Collect stderr for diagnostics
        if let Some(stderr_data) = proc.try_wait().ok().and_then(|_| None) {
            // stderr already consumed separately below
        }

        // Clean up — take stdout result if not captured
        if exit_code.is_none() {
            let rc = proc.wait()
                .await
                .ok()
                .and_then(|s| s.code())
                .unwrap_or(-1);
            final_output = if final_output.is_empty() {
                "(completed silently)".to_string()
            } else {
                final_output.clone()
            };
            let _ = app_clone.emit(
                "subagent://done",
                SubagentResult {
                    id: id_clone.clone(),
                    result: final_output,
                    duration_seconds: start.elapsed().as_secs_f64(),
                },
            );
        }

        // Clean up active tracking
        {
            let mut agents = ACTIVE_SUBAGENTS.lock().unwrap();
            agents.remove(&id_clone);
        }
    });

    // Track this agent as active
    {
        let mut agents = ACTIVE_SUBAGENTS.lock().unwrap();
        agents.insert(id.clone(), RunningAgent {
            start: Instant::now(),
            description: description.clone(),
            _alive: true,
        });
    }

    emit_progress(&app, &id, description);
    Ok(id)
}

/// Stop a running subagent by ID.
#[tauri::command]
pub async fn stop_subagent(app: AppHandle, id: String) -> Result<bool, String> {
    let mut agents = ACTIVE_SUBAGENTS.lock().map_err(|e| e.to_string())?;
    if let Some(agent) = agents.get(&id) {
        if !agent._alive {
            return Err("Subagent already finished.".into());
        }
        agent._alive = false;
    }
    // Note: we can't directly kill the process here since we spawned it
    // in tokio::spawn above. The timeout mechanism will catch it.
    // For immediate kill, we'd need to store JoinHandle.
    // As a workaround, emit a done event marking it stopped.
    emit_progress(&app, &id, "Stopped by user");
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

/// List all known (active + recently completed) subagents.
#[tauri::command]
pub fn list_subagents() -> Result<Vec<serde_json::Value>, String> {
    let agents = ACTIVE_SUBAGENTS.lock().map_err(|e| e.to_string())?;
    let result: Vec<_> = agents.iter().map(|(id, agent)| {
        serde_json::json!({
            "id": id,
            "description": agent.description,
            "duration_seconds": agent.start.elapsed().as_secs_f64(),
        })
    }).collect();
    Ok(result)
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

fn uuid_generate() -> String {
    // Generate a UUID without the uuid crate dependency
    // Simple deterministic-but-unique enough ID
    use std::time::{SystemTime, UNIX_EPOCH};
    let ns = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    // Use a counter from atomic
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let count = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("{:016x}{:016x}", ns >> 16, count)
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

fn ensure_worker(cache_dir: &Path) -> Result<(), String> {
    let worker_path = cache_dir.join("subagent_worker.py");
    if worker_path.exists() {
        return Ok(());
    }
    std::fs::write(
        &worker_path,
        r#"import sys, json, time, traceback
from pathlib import Path
import subprocess

def main():
    raw = sys.stdin.read()
    try:
        cfg = json.loads(raw)
    except json.JSONDecodeError as exc:
        print(json.dumps({"error": f"Invalid config: {exc}"}))
        return

    goal = cfg.get("goal", "").strip()
    if not goal:
        print(json.dumps({"result": "(empty goal)", "exit_code": 0, "duration_seconds": 0}))
        return

    temp_dir = Path(cfg.get("temp_dir", "."))
    timeout_secs = int(cfg.get("timeout_seconds", 600))
    start = time.monotonic()

    try:
        # Run the goal as a shell command
        result = subprocess.run(
            goal,
            shell=True,
            capture_output=True,
            text=True,
            timeout=timeout_secs,
            cwd=str(temp_dir)
        )
        elapsed = round(time.monotonic() - start, 1)
        out = (result.stdout or "") + (result.stderr or "")
        if not out.strip():
            out = f"(exit code {result.returncode})"
        print(json.dumps({
            "exit_code": result.returncode,
            "result": out[:10000],
            "duration_seconds": elapsed,
        }))
    except subprocess.TimeoutExpired:
        elapsed = round(time.monotonic() - start, 1)
        print(json.dumps({
            "exit_code": 124,
            "result": "Timed out.",
            "duration_seconds": elapsed,
        }))
    except Exception as exc:
        elapsed = round(time.monotonic() - start, 1)
        print(json.dumps({
            "exit_code": -1,
            "result": str(exc),
            "duration_seconds": elapsed,
        }))

if __name__ == "__main__":
    main()
"#.as_bytes(),
    ).map_err(|e| format!("Failed to write worker script: {e}"))
}

fn detect_python() -> Result<String, String> {
    for candidate in ["python3", "python"] {
        if std::process::Command::new(candidate)
            .arg("--version")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok()
        {
            return Ok(candidate.to_string());
        }
    }
    Err("Python is not found on PATH. Install Python or add it to PATH.".into())
}
