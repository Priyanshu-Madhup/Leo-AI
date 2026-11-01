//! Long-term memory that runs on this device: Mem0 open source.
//!
//! The app starts a small Python service (`resources/memory_server.py`, run
//! through `uv`, bound to 127.0.0.1) that keeps the facts in an on-disk vector
//! store and turns text into vectors with a local embedding model. Only the
//! short "which facts are in this message" call goes out, through the same
//! OpenRouter key and model the user already set; nothing is sent to Mem0's
//! cloud and no Mem0 account or key exists.
//!
//! The tools in tools.rs (`recall_memory`, `remember`) are thin wrappers over
//! this module, so any agent that is given those tools can use memory.

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::async_runtime::Mutex;
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};

use crate::openrouter::client;

const SERVER_SCRIPT: &str = include_str!("../resources/memory_server.py");
/// Pinned: the service was tested with exactly these.
const PYTHON: &str = "3.12";
const PACKAGES: [&str; 2] = ["mem0ai==2.2.1", "fastembed==0.9.1"];
/// The first start installs Python packages and downloads a small embedding
/// model (about 100 MB); later starts take a few seconds.
const START_TIMEOUT: Duration = Duration::from_secs(600);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_RECALL_FACTS: usize = 8;

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
/// The `uv` shipped in the installer, if any; development uses the PATH.
static UV: OnceLock<Option<PathBuf>> = OnceLock::new();

#[derive(Clone, PartialEq)]
struct Config {
    api_key: String,
    model: String,
}

/// A running service. Dropping it kills the process (and closing its stdin
/// makes the service exit by itself if the app dies first).
struct Sidecar {
    child: Child,
    _stdin: ChildStdin,
    port: u16,
    token: String,
}

#[derive(Default)]
pub struct MemoryState {
    config: Mutex<Option<Config>>,
    sidecar: Mutex<Option<Sidecar>>,
    /// "off", "starting", "ready" or "error: ...".
    status: StdMutex<String>,
}

impl MemoryState {
    pub async fn is_configured(&self) -> bool {
        self.config.lock().await.is_some()
    }

    pub fn status(&self) -> String {
        let s = self.status.lock().unwrap().clone();
        if s.is_empty() {
            "off".into()
        } else {
            s
        }
    }

    fn set_status(&self, s: impl Into<String>) {
        *self.status.lock().unwrap() = s.into();
    }

    pub async fn remember(&self, fact: &str) -> Result<String, String> {
        self.request("/add", json!({ "text": fact })).await?;
        Ok("Saved to memory.".to_string())
    }

    pub async fn recall(&self, query: &str) -> Result<String, String> {
        let data = self
            .request("/search", json!({ "query": query, "top_k": MAX_RECALL_FACTS }))
            .await?;
        Ok(format_results(&data))
    }

    /// `enabled` is the user's switch; the key and model are the ones used for
    /// chatting. Anything missing turns memory off.
    pub async fn configure(&self, app: &AppHandle, enabled: bool, api_key: &str, model: &str) {
        let (key, model) = (api_key.trim(), model.trim());
        let next = (enabled && !key.is_empty() && !model.is_empty())
            .then(|| Config { api_key: key.to_string(), model: model.to_string() });
        {
            let mut current = self.config.lock().await;
            if *current == next {
                return;
            }
            *current = next.clone();
        }
        // New key or model: the running service has the old ones.
        *self.sidecar.lock().await = None;
        if next.is_some() {
            self.set_status("starting");
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                // Warm up in the background so the first use is quick.
                let _ = app.state::<MemoryState>().ensure().await;
            });
        } else {
            self.set_status("off");
        }
    }

    /// Returns the port and token of the running service, starting it first
    /// when needed. Concurrent callers wait for the same start.
    async fn ensure(&self) -> Result<(u16, String), String> {
        let cfg = self
            .config
            .lock()
            .await
            .clone()
            .ok_or_else(|| "Memory is turned off. Turn it on in settings.".to_string())?;
        let mut slot = self.sidecar.lock().await;
        if let Some(s) = slot.as_mut() {
            if matches!(s.child.try_wait(), Ok(None)) {
                return Ok((s.port, s.token.clone()));
            }
            *slot = None;
        }
        self.set_status("starting");
        let dir = DATA_DIR.get().cloned().ok_or("Memory isn't ready yet.")?;
        match start(&cfg, dir).await {
            Ok(sidecar) => {
                let out = (sidecar.port, sidecar.token.clone());
                *slot = Some(sidecar);
                self.set_status("ready");
                Ok(out)
            }
            Err(err) => {
                self.set_status(format!("error: {err}"));
                Err(err)
            }
        }
    }

    async fn request(&self, path: &str, body: Value) -> Result<Value, String> {
        let (port, token) = self.ensure().await?;
        let resp = client()
            .post(format!("http://127.0.0.1:{port}{path}"))
            .header("X-Leo-Token", token)
            .timeout(REQUEST_TIMEOUT)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Memory service unreachable: {e}"))?;
        let status = resp.status();
        let value: Value = resp.json().await.unwrap_or(Value::Null);
        if status.is_success() {
            return Ok(value);
        }
        Err(format!("Memory error {status}: {}", value["error"].as_str().unwrap_or("unknown")))
    }
}

fn format_results(data: &Value) -> String {
    let lines: Vec<String> = data["results"]
        .as_array()
        .into_iter()
        .flatten()
        .take(MAX_RECALL_FACTS)
        .filter_map(|r| r["memory"].as_str())
        .map(|text| format!("- {text}"))
        .collect();

    if lines.is_empty() {
        "No matching memories.".to_string()
    } else {
        lines.join("\n")
    }
}

fn random_token() -> String {
    (0..4)
        .map(|_| format!("{:016x}", RandomState::new().build_hasher().finish()))
        .collect()
}

/// Writes the service script, launches it and waits until it says READY.
async fn start(cfg: &Config, dir: PathBuf) -> Result<Sidecar, String> {
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let script = dir.join("memory_server.py");
    std::fs::write(&script, SERVER_SCRIPT).map_err(|e| e.to_string())?;

    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map_err(|e| e.to_string())?
        .port();
    let token = random_token();

    let uv = UV.get().cloned().flatten().unwrap_or_else(|| PathBuf::from("uv"));
    let mut command = Command::new(uv);
    command.args(["run", "--no-project", "--python", PYTHON]);
    for package in PACKAGES {
        command.args(["--with", package]);
    }
    command
        .arg(&script)
        .current_dir(&dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

    let mut child = command
        .spawn()
        .map_err(|e| format!("couldn't start the memory service: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;

    // Keep the last lines of stderr for the error message and so the pipe
    // never fills up.
    let tail: Arc<StdMutex<Vec<String>>> = Arc::default();
    let tail_writer = tail.clone();
    tauri::async_runtime::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let mut t = tail_writer.lock().unwrap();
            t.push(line);
            if t.len() > 12 {
                t.remove(0);
            }
        }
    });

    let hello = json!({
        "port": port,
        "token": token,
        "data_dir": dir.join("data"),
        "api_key": cfg.api_key,
        "model": cfg.model,
    });
    stdin
        .write_all(format!("{hello}\n").as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    stdin.flush().await.map_err(|e| e.to_string())?;

    let wait_ready = async {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if line.trim() == "READY" {
                return true;
            }
        }
        false
    };
    match tokio::time::timeout(START_TIMEOUT, wait_ready).await {
        Ok(true) => Ok(Sidecar { child, _stdin: stdin, port, token }),
        outcome => {
            let why = if outcome.is_err() { "took too long to start" } else { "stopped while starting" };
            let last = tail.lock().unwrap().last().cloned().unwrap_or_default();
            Err(format!("The memory service {why}. {last}"))
        }
    }
}

#[tauri::command]
pub async fn memory_is_configured(state: tauri::State<'_, MemoryState>) -> Result<bool, String> {
    Ok(state.is_configured().await)
}

/// "off", "starting", "ready" or "error: ...".
#[tauri::command]
pub fn memory_status(state: tauri::State<'_, MemoryState>) -> String {
    state.status()
}

#[tauri::command]
pub async fn memory_configure(
    app: AppHandle,
    state: tauri::State<'_, MemoryState>,
    enabled: bool,
    api_key: String,
    model: String,
) -> Result<(), String> {
    let _ = UV.set(crate::mcp::bundled_uv(&app));
    if DATA_DIR.get().is_none() {
        let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("memory");
        let _ = DATA_DIR.set(dir);
    }
    state.configure(&app, enabled, &api_key, &model).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_results() {
        let data = json!({ "results": [{ "memory": "Lives in Bengaluru" }, { "score": 1 }] });
        assert_eq!(format_results(&data), "- Lives in Bengaluru");
        assert_eq!(format_results(&json!({ "results": [] })), "No matching memories.");
    }

    #[test]
    fn tokens_differ() {
        assert_ne!(random_token(), random_token());
    }

    #[test]
    fn script_is_bundled() {
        assert!(SERVER_SCRIPT.contains("READY"));
    }
}
