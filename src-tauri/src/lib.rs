use serde::Serialize;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, Position, Size, WebviewWindow, WindowEvent};

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(target_os = "windows")]
use window_vibrancy::{apply_acrylic, clear_acrylic};

/// CREATE_NO_WINDOW: the engine must not pop up a console window.
#[cfg(windows)]
const HIDDEN: u32 = 0x0800_0000;

// ---------- Hermes gateway helpers (same pattern as Jarvis) ----------

fn hermes_home() -> PathBuf {
    if let Ok(h) = std::env::var("HERMES_HOME") {
        return PathBuf::from(h);
    }
    let base = std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."));
    base.join("hermes")
}

fn hermes_exe() -> PathBuf {
    hermes_home().join("bin").join("hermes.exe")
}

fn unquote(v: &str) -> String {
    v.trim().trim_matches(|c| c == '"' || c == '\'').to_string()
}

fn read_env_value(name: &str) -> Option<String> {
    let text = std::fs::read_to_string(hermes_home().join(".env")).ok()?;
    let prefix = format!("{name}=");
    text.lines()
        .rev()
        .find_map(|l| l.trim().strip_prefix(&prefix).map(unquote))
        .filter(|v| !v.is_empty())
}

/// Reads model.default / model.provider from config.yaml without a YAML crate.
fn read_model() -> (String, String) {
    let text = std::fs::read_to_string(hermes_home().join("config.yaml")).unwrap_or_default();
    let (mut model, mut provider) = (String::new(), String::new());
    let mut in_model = false;
    for line in text.lines() {
        if !line.starts_with(' ') && !line.starts_with('\t') {
            in_model = line.trim_end() == "model:";
            continue;
        }
        if in_model {
            let t = line.trim();
            if let Some(v) = t.strip_prefix("default:") {
                model = unquote(v);
            } else if let Some(v) = t.strip_prefix("provider:") {
                provider = unquote(v);
            }
        }
    }
    (model, provider)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HermesConfig {
    base: String,
    key: String,
    model: String,
    provider: String,
    has_model_key: bool,
}

fn base_url() -> String {
    let port = read_env_value("API_SERVER_PORT").unwrap_or_else(|| "8642".into());
    let host = read_env_value("API_SERVER_HOST").unwrap_or_else(|| "127.0.0.1".into());
    format!("http://{host}:{port}")
}

#[tauri::command]
fn hermes_config() -> Result<HermesConfig, String> {
    let key = read_env_value("API_SERVER_KEY")
        .ok_or("API_SERVER_KEY is missing from the Hermes .env, so the API server is not enabled.")?;
    let (model, provider) = read_model();
    Ok(HermesConfig {
        base: base_url(),
        key,
        model,
        provider,
        has_model_key: read_env_value("OPENROUTER_API_KEY").is_some(),
    })
}

async fn healthy(client: &reqwest::Client) -> bool {
    matches!(client.get(format!("{}/health", base_url())).send().await, Ok(r) if r.status().is_success())
}

/// True once the gateway reports the API server connected (health answers a
/// moment earlier, while chat requests would still be refused).
fn api_connected() -> bool {
    let text = std::fs::read_to_string(hermes_home().join("gateway_state.json")).unwrap_or_default();
    let v: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
    v["gateway_state"] == "running" && v["platforms"]["api_server"]["state"] == "connected"
}

fn spawn_gateway() -> Result<(), String> {
    let exe = hermes_exe();
    if !exe.exists() {
        return Err(format!("Hermes is not installed at {}", exe.display()));
    }
    let mut cmd = Command::new(exe);
    cmd.args(["gateway", "run", "--quiet"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(HIDDEN);
    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("Could not start the Hermes gateway: {e}"))
}

#[tauri::command]
async fn ensure_gateway() -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .map_err(|e| e.to_string())?;
    if healthy(&client).await && api_connected() {
        return Ok(());
    }
    if !healthy(&client).await {
        spawn_gateway()?;
    }
    for _ in 0..90 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        if healthy(&client).await && api_connected() {
            return Ok(());
        }
    }
    Err("The Hermes gateway did not become ready in 45 seconds. Run `hermes gateway run` in a terminal to see why.".into())
}

#[tauri::command]
async fn restart_gateway() -> Result<(), String> {
    let mut cmd = Command::new(hermes_exe());
    cmd.args(["gateway", "stop"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(HIDDEN);
    let _ = cmd.status();
    tokio::time::sleep(Duration::from_secs(2)).await;
    ensure_gateway().await
}

#[tauri::command]
fn hermes_set(key: String, value: String) -> Result<(), String> {
    // Only the two settings the UI edits; the page can never set arbitrary keys.
    let allowed = ["model.default", "OPENROUTER_API_KEY"];
    if !allowed.contains(&key.as_str()) {
        return Err("That setting cannot be changed from here.".into());
    }
    let mut cmd = Command::new(hermes_exe());
    cmd.args(["config", "set", &key, &value])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(HIDDEN);
    let out = cmd.output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

// ---------- window management (from original Leo — untouched) ----------

fn position_top_right_inner(window: &WebviewWindow) -> tauri::Result<()> {
    let monitor = window.current_monitor()?.or(window.primary_monitor()?).ok_or_else(|| tauri::Error::WindowNotFound)?;
    let scale = monitor.scale_factor();
    let screen_size = monitor.size();
    let win_size = window.outer_size()?;
    let top_clearance = (34.0 * scale).round() as i32;
    let x = screen_size.width as i32 - win_size.width as i32;
    let y = top_clearance;
    let _ = window.set_position(Position::Physical(PhysicalPosition { x, y }));
    window.show()?;
    let _ = window.set_focus();
    Ok(())
}

static BLUR_ENABLED: AtomicBool = AtomicBool::new(true);
static FULL_VIEW: AtomicBool = AtomicBool::new(true);

fn set_glass(window: &WebviewWindow, on: bool) {
    FULL_VIEW.store(on, Ordering::SeqCst);
    if on && BLUR_ENABLED.load(Ordering::SeqCst) {
        if let Err(err) = apply_acrylic(window, Some((16, 16, 18, 6))) {
            eprintln!("acrylic unavailable: {err}");
        }
    } else {
        let _ = clear_acrylic(window);
    }
    let _ = window.set_shadow(on);
}

// ---------- where the minimised orb lives ----------

static WIDGET_POS: Mutex<Option<(i32, i32)>> = Mutex::new(None);
static WIDGET_POS_LOADED: AtomicBool = AtomicBool::new(false);

fn widget_pos_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|dir| dir.join("widget-position.json"))
}

fn widget_pos(app: &AppHandle) -> Option<(i32, i32)> {
    if !WIDGET_POS_LOADED.swap(true, Ordering::SeqCst) {
        let saved = widget_pos_file(app)
            .and_then(|file| std::fs::read_to_string(file).ok())
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
        if let Some(v) = saved {
            if let (Some(x), Some(y)) = (v["x"].as_i64(), v["y"].as_i64()) {
                let (mut x, mut y) = (x as i32, y as i32);
                if v["v"].as_i64() != Some(2) {
                    let scale = app
                        .get_webview_window("main")
                        .and_then(|w| w.scale_factor().ok())
                        .unwrap_or(1.0);
                    x += ((OLD_WIDGET_ORB_CENTER.0 - ORB_CENTER_IN_WIDGET.0) * scale).round() as i32;
                    y += ((OLD_WIDGET_ORB_CENTER.1 - ORB_CENTER_IN_WIDGET.1) * scale).round() as i32;
                }
                *WIDGET_POS.lock().unwrap() = Some((x, y));
            }
        }
    }
    *WIDGET_POS.lock().unwrap()
}

fn save_widget_pos(app: &AppHandle) {
    let Some((x, y)) = *WIDGET_POS.lock().unwrap() else { return };
    let Some(file) = widget_pos_file(app) else { return };
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(file, serde_json::json!({ "x": x, "y": y, "v": 2 }).to_string());
}

fn clamp_to_screen(window: &WebviewWindow, x: i32, y: i32) -> tauri::Result<(i32, i32)> {
    let monitors = window.available_monitors()?;
    let hit = monitors.iter().find(|m| {
        let p = m.position();
        let s = m.size();
        x >= p.x && x < p.x + s.width as i32 && y >= p.y && y < p.y + s.height as i32
    });
    let Some(m) = hit.or(monitors.first()) else { return Ok((x, y)) };
    let scale = m.scale_factor();
    let (w, h) = ((WIDGET_SIZE.0 * scale).round() as i32, (WIDGET_SIZE.1 * scale).round() as i32);
    let (p, s) = (m.position(), m.size());
    Ok((x.clamp(p.x, (p.x + s.width as i32 - w).max(p.x)), y.clamp(p.y, (p.y + s.height as i32 - h).max(p.y))))
}

fn place_widget(window: &WebviewWindow, saved: Option<(i32, i32)>) -> tauri::Result<()> {
    let Some((x, y)) = saved else { return position_top_right_inner(window); };
    let (x, y) = clamp_to_screen(window, x, y)?;
    let _ = window.set_position(Position::Physical(PhysicalPosition { x, y }));
    window.show()?;
    let _ = window.set_focus();
    Ok(())
}

const WIDGET_SIZE: (f64, f64) = (120.0, 120.0);
const OLD_WIDGET_ORB_CENTER: (f64, f64) = (80.0, 65.0);
const FULL_SIZE: (f64, f64) = (440.0, 700.0);

fn apply_mode(window: &WebviewWindow, mode: &str, quiet: bool) -> tauri::Result<()> {
    if mode == "widget" {
        let saved = widget_pos(window.app_handle());
        let _ = window.set_size(Size::Logical(LogicalSize { width: WIDGET_SIZE.0, height: WIDGET_SIZE.1 }));
        let _ = window.set_skip_taskbar(true);
        set_glass(window, false);
        return place_widget(window, saved);
    }
    if !FULL_VIEW.load(Ordering::SeqCst) {
        save_widget_pos(window.app_handle());
    }
    let monitor = window.current_monitor()?.or(window.primary_monitor()?).ok_or_else(|| tauri::Error::WindowNotFound)?;
    let scale = monitor.scale_factor();
    let screen = monitor.size();
    let height = FULL_SIZE.1.min(screen.height as f64 / scale - 80.0);
    if !quiet {
        let _ = window.set_size(Size::Logical(LogicalSize { width: FULL_SIZE.0, height }));
    }
    let _ = window.set_skip_taskbar(false);
    if quiet {
        FULL_VIEW.store(true, Ordering::SeqCst);
    } else {
        set_glass(window, true);
    }
    let origin = monitor.position();
    let x = origin.x + ((screen.width as f64 - FULL_SIZE.0 * scale) / 2.0).round() as i32;
    let y = origin.y + ((screen.height as f64 - height * scale) / 2.0).round() as i32;
    if quiet {
        move_window(window, x, y, (FULL_SIZE.0 * scale).round() as u32, (height * scale).round() as u32)?;
    } else {
        window.set_position(Position::Physical(PhysicalPosition { x, y }))?;
    }
    window.show()?;
    let _ = window.set_focus();
    Ok(())
}

fn widget_target(window: &WebviewWindow, saved: Option<(i32, i32)>) -> tauri::Result<(i32, i32)> {
    if let Some((x, y)) = saved {
        return clamp_to_screen(window, x, y);
    }
    let monitor = window.current_monitor()?.or(window.primary_monitor()?).ok_or_else(|| tauri::Error::WindowNotFound)?;
    let scale = monitor.scale_factor();
    let width = (WIDGET_SIZE.0 * scale).round() as i32;
    let p = monitor.position();
    Ok((p.x + monitor.size().width as i32 - width, p.y + (34.0 * scale).round() as i32))
}

const ORB_CENTER_IN_WIDGET: (f64, f64) = (60.0, 60.0);
const FLIGHT_SECONDS: f64 = 0.6 * 1.15;
const MINIMISE_SPEED: f64 = 0.75;

fn ease_in_out(t: f64) -> f64 {
    if t < 0.5 { 4.0 * t * t * t } else { 1.0 - (-2.0 * t + 2.0).powi(3) / 2.0 }
}

#[tauri::command]
fn glass_off(window: WebviewWindow) {
    #[cfg(target_os = "windows")]
    let _ = clear_acrylic(&window);
    let _ = window.set_shadow(false);
}

#[tauri::command]
fn shrink_to_orb_window(window: WebviewWindow) -> Result<(), String> {
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.outer_size().map_err(|e| e.to_string())?;
    let centre = (pos.x as f64 + size.width as f64 / 2.0, pos.y as f64 + size.height as f64 / 2.0);
    let (w, h) = ((WIDGET_SIZE.0 * scale).round() as u32, (WIDGET_SIZE.1 * scale).round() as u32);
    move_window(&window, (centre.0 - ORB_CENTER_IN_WIDGET.0 * scale).round() as i32, (centre.1 - ORB_CENTER_IN_WIDGET.1 * scale).round() as i32, w, h).map_err(|e| e.to_string())
}

#[tauri::command]
async fn fly_to_orb(window: WebviewWindow) -> Result<(), String> { fly(window).await.map_err(|e| e.to_string()) }

async fn fly(window: WebviewWindow) -> tauri::Result<()> {
    let saved = widget_pos(window.app_handle());
    let scale = window.scale_factor()?;
    let pos = window.outer_position()?;
    let size = window.outer_size()?;
    let (to_x, to_y) = widget_target(&window, saved)?;
    let dot = (pos.x as f64 + size.width as f64 / 2.0, pos.y as f64 + size.height as f64 / 2.0);
    let goal = (to_x as f64 + ORB_CENTER_IN_WIDGET.0 * scale, to_y as f64 + ORB_CENTER_IN_WIDGET.1 * scale);
    glide(&window, goal.0 - dot.0, goal.1 - dot.1, FLIGHT_SECONDS * MINIMISE_SPEED).await
}

#[tauri::command]
async fn fly_to_center(window: WebviewWindow) -> Result<(), String> { fly_center(window).await.map_err(|e| e.to_string()) }

async fn fly_center(window: WebviewWindow) -> tauri::Result<()> {
    let _ = widget_pos(window.app_handle());
    save_widget_pos(window.app_handle());
    FULL_VIEW.store(true, Ordering::SeqCst);
    let monitor = window.current_monitor()?.or(window.primary_monitor()?).ok_or_else(|| tauri::Error::WindowNotFound)?;
    let scale = window.scale_factor()?;
    let pos = window.outer_position()?;
    let (origin, area) = (monitor.position(), monitor.size());
    let dot = (pos.x as f64 + ORB_CENTER_IN_WIDGET.0 * scale, pos.y as f64 + ORB_CENTER_IN_WIDGET.1 * scale);
    let goal = (origin.x as f64 + area.width as f64 / 2.0, origin.y as f64 + area.height as f64 / 2.0);
    glide(&window, goal.0 - dot.0, goal.1 - dot.1, FLIGHT_SECONDS).await
}

async fn glide(window: &WebviewWindow, dx: f64, dy: f64, seconds: f64) -> tauri::Result<()> {
    let pos = window.outer_position()?;
    let size = window.outer_size()?;
    let started = std::time::Instant::now();
    loop {
        let t = (started.elapsed().as_secs_f64() / seconds).min(1.0);
        let e = ease_in_out(t);
        move_window(window, pos.x + (dx * e).round() as i32, pos.y + (dy * e).round() as i32, size.width, size.height)?;
        if t >= 1.0 { return Ok(()); }
        tokio::time::sleep(std::time::Duration::from_millis(4)).await;
    }
}

#[tauri::command]
fn glass_on(window: WebviewWindow) { set_glass(&window, true); }

fn move_window(window: &WebviewWindow, x: i32, y: i32, w: u32, h: u32) -> tauri::Result<()> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER};
        if let Ok(hwnd) = window.hwnd() {
            unsafe { SetWindowPos(hwnd.0 as _, std::ptr::null_mut(), x, y, w as i32, h as i32, SWP_NOZORDER | SWP_NOACTIVATE) };
            return Ok(());
        }
    }
    let _ = window.set_size(Size::Physical(PhysicalSize { width: w, height: h }));
    window.set_position(Position::Physical(PhysicalPosition { x, y }))
}

#[tauri::command]
fn set_blur(window: WebviewWindow, enabled: bool) {
    BLUR_ENABLED.store(enabled, Ordering::SeqCst);
    if FULL_VIEW.load(Ordering::SeqCst) { set_glass(&window, true); }
}

#[tauri::command]
async fn set_mode(window: WebviewWindow, mode: String, quiet: Option<bool>) -> Result<(), String> {
    apply_mode(&window, &mode, quiet == Some(true)).map_err(|e| e.to_string())
}

#[tauri::command]
fn set_shortcut(app: AppHandle, shortcut: String) -> Result<(), String> {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
    let gs = app.global_shortcut();
    gs.unregister_all().map_err(|e| e.to_string())?;
    let shortcut = shortcut.trim();
    if shortcut.is_empty() { return Ok(()); }
    gs.on_shortcut(shortcut, |app, _shortcut, event| {
        if event.state() != ShortcutState::Pressed { return; }
        if let Some(window) = app.get_webview_window("main") {
            let restored = window.is_minimized().unwrap_or(false) || !window.is_visible().unwrap_or(true);
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            let _ = app.emit("shortcut://pressed", restored);
        }
    }).map_err(|_| "That shortcut isn't valid or is already used by another app.".to_string())
}

// ---------- module declarations ----------
mod updater;
mod subagent;

#[cfg(test)]
mod glide_tests {
    use super::ease_in_out;

    #[test]
    fn flight_curve_runs_from_zero_to_one_without_going_back() {
        assert!(ease_in_out(0.0).abs() < 1e-9);
        assert!((ease_in_out(1.0) - 1.0).abs() < 1e-9);
        let mut last = 0.0;
        for i in 1..=100 {
            let v = ease_in_out(i as f64 / 100.0);
            assert!(v >= last, "curve went backwards at {i}");
            last = v;
        }
        assert!((ease_in_out(0.5) - 0.5).abs() < 1e-9);
    }
}

// ---------- entry point ----------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            hermes_config,
            ensure_gateway,
            restart_gateway,
            hermes_set,
            set_mode,
            glass_off,
            glass_on,
            shrink_to_orb_window,
            fly_to_orb,
            fly_to_center,
            set_blur,
            set_shortcut,
            updater::check_for_updates,
            subagent::spawn_subagent,
            subagent::stop_subagent,
            subagent::list_subagents,
        ])
        .setup(|app| {
            let window = app.get_webview_window("main").expect("main window must exist");
            if let Err(err) = apply_mode(&window, "widget", false) {
                eprintln!("failed to position window: {err}");
                let _ = window.show();
            }
            // Track the orb while it is minimised, and save its spot on exit.
            let handle = app.handle().clone();
            window.on_window_event(move |event| match event {
                WindowEvent::Moved(pos) if !FULL_VIEW.load(Ordering::SeqCst) => {
                    *WIDGET_POS.lock().unwrap() = Some((pos.x, pos.y));
                }
                WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed => save_widget_pos(&handle),
                _ => {}
            });
            // First thing: pick up a newer release if there is one.
            updater::check_on_launch(app.handle());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Leo");
}
