use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn hidden_command(program: impl AsRef<OsStr>) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyBrowserSessionRef {
    pub account_id: String,
    pub account_label: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserSessionLaunchRequest {
    pub account_id: String,
    pub account_label: String,
    #[serde(default)]
    pub session_key: Option<String>,
    #[serde(default)]
    pub legacy_sessions: Vec<LegacyBrowserSessionRef>,
    pub start_url: Option<String>,
    pub proxy_server: Option<String>,
    pub timezone: Option<String>,
    pub locale: Option<String>,
    pub python_path: Option<String>,
    #[serde(default)]
    pub automation: Option<String>,
    #[serde(default)]
    pub entry_id: Option<String>,
    #[serde(default)]
    pub login_email: Option<String>,
    #[serde(default)]
    pub login_password: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PythonLaunchPayload {
    account_id: String,
    session_dir: String,
    #[serde(default)]
    legacy_session_dirs: Vec<String>,
    proxy_server: Option<String>,
    start_url: Option<String>,
    timezone: Option<String>,
    locale: Option<String>,
    #[serde(default)]
    automation: Option<String>,
    #[serde(default)]
    entry_id: Option<String>,
    #[serde(default)]
    login_email: Option<String>,
    #[serde(default)]
    login_password: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PythonLaunchResponse {
    ok: bool,
    started: Option<bool>,
    error: Option<String>,
    session_id: Option<String>,
    account_id: Option<String>,
    browser_executable: Option<String>,
    session_data_dir: Option<String>,
    fingerprint_path: Option<String>,
    proxy_label: Option<String>,
    fingerprint_summary: Option<String>,
    start_url: Option<String>,
    cookies_persisted: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserSessionLaunchResult {
    pub session_id: String,
    pub account_id: String,
    pub browser_executable: String,
    pub session_data_dir: String,
    pub fingerprint_path: String,
    pub proxy_label: Option<String>,
    pub fingerprint_summary: String,
    pub start_url: Option<String>,
    pub cookies_persisted: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CamoufoxCheckResult {
    pub ready: bool,
    pub message: String,
    pub version: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionRunningMarker {
    account_id: String,
    pid: u32,
}

#[derive(Clone, Default)]
pub struct BrowserSessionRegistry(Arc<Mutex<HashMap<String, u32>>>);

impl BrowserSessionRegistry {
    pub fn register(&self, account_id: String, pid: u32) {
        self.0.lock().unwrap().insert(account_id, pid);
    }

    pub fn unregister(&self, account_id: &str) {
        self.0.lock().unwrap().remove(account_id);
    }

    pub fn contains(&self, account_id: &str) -> bool {
        self.0.lock().unwrap().contains_key(account_id)
    }

    pub fn pid(&self, account_id: &str) -> Option<u32> {
        self.0
            .lock()
            .unwrap()
            .get(account_id)
            .copied()
            .filter(|pid| *pid != 0)
    }

    pub fn kill_all(&self) {
        let pids: Vec<u32> = self.0.lock().unwrap().values().copied().collect();
        for pid in pids {
            kill_process_tree(pid);
        }
    }

    fn registered_ids(&self) -> Vec<String> {
        self.0.lock().unwrap().keys().cloned().collect()
    }
}

fn kill_process_tree(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(windows)]
    {
        let _ = hidden_command("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("kill")
            .args(["-9", &pid.to_string()])
            .status();
    }
}

fn marker_pid(app: &AppHandle, session_id: &str) -> Option<u32> {
    let base = app.path().app_data_dir().ok()?.join("browser-sessions");
    let entries = fs::read_dir(base).ok()?;
    for entry in entries.flatten() {
        let marker_path = entry.path().join("session-running.json");
        let Ok(raw) = fs::read_to_string(&marker_path) else {
            continue;
        };
        let Ok(marker) = serde_json::from_str::<SessionRunningMarker>(&raw) else {
            continue;
        };
        if marker.account_id == session_id && is_pid_running(marker.pid) {
            return Some(marker.pid);
        }
    }
    None
}

pub fn stop_browser_session(
    app: &AppHandle,
    registry: &BrowserSessionRegistry,
    session_id: &str,
) -> Result<(), String> {
    let session_id = session_id.trim();
    if session_id.is_empty() {
        return Err("Missing browser session.".to_string());
    }
    let pid = registry
        .pid(session_id)
        .or_else(|| marker_pid(app, session_id))
        .ok_or_else(|| "That browser session is not running.".to_string())?;
    kill_process_tree(pid);
    Ok(())
}

fn is_pid_running(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
        use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};

        unsafe {
            let Ok(handle) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) else {
                return false;
            };
            let running = WaitForSingleObject(handle, 0) == WAIT_TIMEOUT;
            let _ = CloseHandle(handle);
            running
        }
    }
    #[cfg(not(windows))]
    {
        Path::new(&format!("/proc/{pid}")).exists()
    }
}

fn running_ids_from_markers(app: &AppHandle) -> HashSet<String> {
    let mut ids = HashSet::new();
    let Ok(base) = app.path().app_data_dir().map(|dir| dir.join("browser-sessions")) else {
        return ids;
    };
    if !base.is_dir() {
        return ids;
    }

    let Ok(entries) = fs::read_dir(base) else {
        return ids;
    };

    for entry in entries.flatten() {
        let marker_path = entry.path().join("session-running.json");
        let Ok(raw) = fs::read_to_string(&marker_path) else {
            continue;
        };
        let Ok(marker) = serde_json::from_str::<SessionRunningMarker>(&raw) else {
            let _ = fs::remove_file(&marker_path);
            continue;
        };
        if is_pid_running(marker.pid) {
            ids.insert(marker.account_id);
        } else {
            let _ = fs::remove_file(marker_path);
        }
    }

    ids
}

pub fn list_running_browser_sessions(
    app: &AppHandle,
    registry: &BrowserSessionRegistry,
) -> Vec<String> {
    let mut ids: HashSet<String> = registry.registered_ids().into_iter().collect();
    ids.extend(running_ids_from_markers(app));
    let mut sorted: Vec<String> = ids.into_iter().collect();
    sorted.sort();
    sorted
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutomationLine {
    ok: bool,
    event: Option<String>,
    entry_id: Option<String>,
    message: Option<String>,
    error: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EntryAutomationEvent {
    entry_id: String,
    ok: bool,
    message: String,
}

fn watch_browser_session(
    app: AppHandle,
    registry: BrowserSessionRegistry,
    account_id: String,
    mut child: std::process::Child,
    lines: mpsc::Receiver<Result<String, String>>,
) {
    let app_events = app.clone();
    thread::spawn(move || {
        while let Ok(Ok(line)) = lines.recv() {
            let Ok(parsed) = serde_json::from_str::<AutomationLine>(&line) else {
                continue;
            };
            if parsed.event.as_deref() == Some("automation-progress") {
                let Some(entry_id) = parsed.entry_id.clone().filter(|value| !value.trim().is_empty()) else {
                    continue;
                };
                let message = parsed
                    .message
                    .clone()
                    .filter(|value| !value.trim().is_empty())
                    .unwrap_or_else(|| "Waiting in the browser.".to_string());
                let _ = app_events.emit(
                    "entry-automation-progress",
                    EntryAutomationEvent {
                        entry_id,
                        ok: true,
                        message,
                    },
                );
                continue;
            }
            if parsed.event.as_deref() != Some("automation") {
                continue;
            }
            let Some(entry_id) = parsed.entry_id.filter(|value| !value.trim().is_empty()) else {
                continue;
            };
            let message = parsed
                .message
                .or(parsed.error)
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| {
                    if parsed.ok {
                        "Automation finished.".to_string()
                    } else {
                        "Automation failed.".to_string()
                    }
                });
            let _ = app_events.emit(
                "entry-automation",
                EntryAutomationEvent {
                    entry_id,
                    ok: parsed.ok,
                    message,
                },
            );
        }
    });

    thread::spawn(move || {
        let _ = child.wait();
        registry.unregister(&account_id);
        let _ = app.emit("browser-session-ended", account_id);
    });
}

fn sanitize_session_segment(value: &str) -> String {
    value
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_') {
                ch
            } else {
                '_'
            }
        })
        .collect()
}

fn browser_sessions_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("browser-sessions"))
        .map_err(|error| error.to_string())
}

fn session_dir(app: &AppHandle, account_id: &str, account_label: &str) -> Result<PathBuf, String> {
    Ok(browser_sessions_root(app)?.join(format!(
        "{}_{}",
        sanitize_session_segment(account_id),
        sanitize_session_segment(account_label)
    )))
}

fn email_session_dir(app: &AppHandle, session_key: &str) -> Result<PathBuf, String> {
    let key = session_key.trim().to_lowercase();
    if key.is_empty() {
        return Err("sessionKey is empty.".to_string());
    }
    Ok(browser_sessions_root(app)?.join(format!("email_{}", sanitize_session_segment(&key))))
}

fn resolve_session_dir(
    app: &AppHandle,
    account_id: &str,
    account_label: &str,
    session_key: Option<&str>,
) -> Result<PathBuf, String> {
    if let Some(key) = session_key.map(str::trim).filter(|value| !value.is_empty()) {
        return email_session_dir(app, key);
    }
    session_dir(app, account_id, account_label)
}

fn registry_session_id(account_id: &str, session_key: Option<&str>) -> String {
    session_key
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.to_lowercase())
        .unwrap_or_else(|| account_id.to_string())
}

fn legacy_session_dirs(
    app: &AppHandle,
    refs: &[LegacyBrowserSessionRef],
    current: &Path,
) -> Vec<String> {
    let mut dirs = Vec::new();
    for item in refs {
        let Ok(dir) = session_dir(app, &item.account_id, &item.account_label) else {
            continue;
        };
        if dir == current || !dir.is_dir() {
            continue;
        }
        let has_state = dir.join("storage_state.json").is_file()
            || dir.join("camoufox_config.json").is_file()
            || dir.join("fingerprint.json").is_file();
        if has_state {
            dirs.push(dir.display().to_string());
        }
    }
    dirs
}

fn session_already_open(app: &AppHandle, registry: &BrowserSessionRegistry, session_id: &str) -> bool {
    registry.contains(session_id) || running_ids_from_markers(app).contains(session_id)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BundledRuntimeInfo {
    pub available: bool,
    pub python_path: Option<String>,
    pub launcher_script_path: Option<String>,
}

fn project_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn bundled_resource_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().resource_dir().ok()
}

fn dev_launcher_script_path() -> PathBuf {
    project_root()
        .join("scripts")
        .join("camoufox")
        .join("launch_session.py")
}

fn dev_check_script_path() -> PathBuf {
    project_root()
        .join("scripts")
        .join("camoufox")
        .join("check_camoufox.py")
}

fn bundled_launcher_script_path(resource_dir: &Path) -> PathBuf {
    resource_dir.join("camoufox").join("launch_session.py")
}

fn bundled_check_script_path(resource_dir: &Path) -> PathBuf {
    resource_dir.join("camoufox").join("check_camoufox.py")
}

fn dev_cancel_script_path() -> PathBuf {
    project_root()
        .join("scripts")
        .join("camoufox")
        .join("fetch_target_cancel_reasons.py")
}

fn bundled_cancel_script_path(resource_dir: &Path) -> PathBuf {
    resource_dir
        .join("camoufox")
        .join("fetch_target_cancel_reasons.py")
}

fn cancel_script_path(app: &AppHandle) -> PathBuf {
    if let Some(resource_dir) = bundled_resource_dir(app) {
        let bundled = bundled_cancel_script_path(&resource_dir);
        if bundled.exists() {
            return bundled;
        }
    }
    dev_cancel_script_path()
}

fn dev_track_script_path() -> PathBuf {
    project_root()
        .join("scripts")
        .join("camoufox")
        .join("crawl_17track.py")
}

fn bundled_track_script_path(resource_dir: &Path) -> PathBuf {
    resource_dir.join("camoufox").join("crawl_17track.py")
}

fn track_script_path(app: &AppHandle) -> PathBuf {
    if let Some(resource_dir) = bundled_resource_dir(app) {
        let bundled = bundled_track_script_path(&resource_dir);
        if bundled.exists() {
            return bundled;
        }
    }
    dev_track_script_path()
}

fn dev_ups_track_script_path() -> PathBuf {
    project_root()
        .join("scripts")
        .join("camoufox")
        .join("crawl_ups.py")
}

fn bundled_ups_track_script_path(resource_dir: &Path) -> PathBuf {
    resource_dir.join("camoufox").join("crawl_ups.py")
}

fn ups_track_script_path(app: &AppHandle) -> PathBuf {
    if let Some(resource_dir) = bundled_resource_dir(app) {
        let bundled = bundled_ups_track_script_path(&resource_dir);
        if bundled.exists() {
            return bundled;
        }
    }
    dev_ups_track_script_path()
}

fn bundled_python_path(resource_dir: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        resource_dir.join("python").join("python.exe")
    }
    #[cfg(not(windows))]
    {
        resource_dir.join("python").join("bin").join("python3")
    }
}

pub fn stop_bundled_python_runtime(app: &AppHandle) {
    app.state::<BrowserSessionRegistry>().kill_all();
    #[cfg(windows)]
    {
        // Only stop this app's bundled interpreter. Killing every python.exe
        // also kills the session launcher before it can print its status line.
        let _ = hidden_command("powershell")
            .args([
                "-NoProfile",
                "-WindowStyle",
                "Hidden",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                "Get-CimInstance Win32_Process | Where-Object ExecutablePath -Like '*\\Profile Generator\\python\\*' | Stop-Process -Force -ErrorAction SilentlyContinue",
            ])
            .status();
    }
    let _ = app;
}

fn launcher_script_path(app: &AppHandle) -> PathBuf {
    if let Some(resource_dir) = bundled_resource_dir(app) {
        let bundled = bundled_launcher_script_path(&resource_dir);
        if bundled.exists() {
            return bundled;
        }
    }
    dev_launcher_script_path()
}

fn check_script_path(app: &AppHandle) -> PathBuf {
    if let Some(resource_dir) = bundled_resource_dir(app) {
        let bundled = bundled_check_script_path(&resource_dir);
        if bundled.exists() {
            return bundled;
        }
    }
    dev_check_script_path()
}

fn resolve_python_executable(app: &AppHandle, requested: Option<&str>) -> PathBuf {
    if let Some(path) = requested.map(str::trim).filter(|value| !value.is_empty()) {
        return PathBuf::from(path);
    }

    if let Some(resource_dir) = bundled_resource_dir(app) {
        let bundled = bundled_python_path(&resource_dir);
        if bundled.exists() {
            return bundled;
        }
    }

    let root = project_root();
    let candidates = [
        root.join(".venv").join("Scripts").join("python.exe"),
        root.join(".venv").join("bin").join("python"),
        PathBuf::from("python3"),
        PathBuf::from("python"),
    ];

    for candidate in candidates {
        if candidate.exists() {
            return candidate;
        }
    }

    PathBuf::from("python")
}

fn python_env(app: &AppHandle, python: &Path) -> HashMap<String, String> {
    let mut env: HashMap<String, String> = std::env::vars().collect();
    env.insert("PYTHONUTF8".to_string(), "1".to_string());
    env.insert("PYTHONIOENCODING".to_string(), "utf-8".to_string());
    let Some(resource_dir) = bundled_resource_dir(app) else {
        return env;
    };

    let bundled_python = bundled_python_path(&resource_dir);
    if !bundled_python.exists() || python != bundled_python {
        return env;
    }

    let python_dir = resource_dir.join("python");

    #[cfg(windows)]
    {
        env.insert(
            "PYTHONHOME".to_string(),
            python_dir.display().to_string(),
        );
        env.insert(
            "PYTHONPATH".to_string(),
            python_dir.join("Lib").join("site-packages").display().to_string(),
        );
    }
    #[cfg(not(windows))]
    {
        env.insert(
            "PYTHONHOME".to_string(),
            python_dir.display().to_string(),
        );
        let site_packages = python_dir.join("lib").join("site-packages");
        if site_packages.exists() {
            env.insert("PYTHONPATH".to_string(), site_packages.display().to_string());
        }
    }

    let camoufox_cache = python_dir.join("camoufox-cache");
    if camoufox_cache.exists() {
        env.insert(
            "PLAYWRIGHT_BROWSERS_PATH".to_string(),
            camoufox_cache.display().to_string(),
        );
        env.insert(
            "CAMOUFOX_CACHE_DIR".to_string(),
            camoufox_cache.display().to_string(),
        );
    }

    env
}

pub fn bundled_runtime_info(app: &AppHandle) -> BundledRuntimeInfo {
    let python = resolve_python_executable(app, None);
    let script = launcher_script_path(app);
    let bundled = bundled_resource_dir(app)
        .map(|dir| bundled_python_path(&dir).exists() && bundled_launcher_script_path(&dir).exists())
        .unwrap_or(false);

    BundledRuntimeInfo {
        available: bundled,
        python_path: if python.exists() {
            Some(python.display().to_string())
        } else {
            None
        },
        launcher_script_path: if script.exists() {
            Some(script.display().to_string())
        } else {
            None
        },
    }
}

fn mask_proxy_label(proxy_server: &str) -> String {
    proxy_server
        .split('@')
        .next_back()
        .unwrap_or(proxy_server)
        .split("://")
        .nth(1)
        .unwrap_or(proxy_server)
        .to_string()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyTestResult {
    pub ok: bool,
    pub message: String,
}

fn friendly_proxy_error(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        return "Proxy connection timed out.".to_string();
    }
    if error.is_connect() {
        return format!("Could not connect through proxy: {error}");
    }
    error.to_string()
}

async fn test_proxy_async(proxy_server: &str) -> Result<ProxyTestResult, String> {
    let proxy = reqwest::Proxy::all(proxy_server)
        .map_err(|error| format!("Invalid proxy URL: {error}"))?;

    let client = reqwest::Client::builder()
        .proxy(proxy)
        .timeout(Duration::from_secs(10))
        .connect_timeout(Duration::from_secs(6))
        .build()
        .map_err(|error| format!("Could not build HTTP client: {error}"))?;

    let response = match client.get("https://api.ipify.org?format=json").send().await {
        Ok(response) => response,
        Err(error) => {
            return Ok(ProxyTestResult {
                ok: false,
                message: friendly_proxy_error(&error),
            });
        }
    };

    if !response.status().is_success() {
        return Ok(ProxyTestResult {
            ok: false,
            message: format!("Proxy returned HTTP {}.", response.status()),
        });
    }

    Ok(ProxyTestResult {
        ok: true,
        message: "Proxy connection successful.".to_string(),
    })
}

pub async fn test_proxy(proxy_server: String) -> Result<ProxyTestResult, String> {
    let proxy_server = proxy_server.trim();
    if proxy_server.is_empty() {
        return Ok(ProxyTestResult {
            ok: false,
            message: "No proxy configured.".to_string(),
        });
    }

    test_proxy_async(proxy_server).await
}

pub fn check_camoufox(
    app: &AppHandle,
    python_path: Option<String>,
) -> Result<CamoufoxCheckResult, String> {
    let python = resolve_python_executable(app, python_path.as_deref());
    let script = check_script_path(app);
    if !script.exists() {
        return Err(format!(
            "Camoufox check script not found at {}",
            script.display()
        ));
    }

    let output = hidden_command(&python)
        .arg(&script)
        .envs(python_env(app, &python))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|error| format!("Failed to run Python ({}): {error}", python.display()))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    if let Ok(parsed) = serde_json::from_str::<CamoufoxCheckResult>(&stdout) {
        return Ok(parsed);
    }

    let stderr = String::from_utf8_lossy(&output.stderr);
    Ok(CamoufoxCheckResult {
        ready: false,
        message: if stderr.trim().is_empty() {
            format!(
                "Camoufox check failed. Install with: pip install -r requirements-camoufox.txt && python -m camoufox fetch. Output: {}",
                stdout.trim()
            )
        } else {
            stderr.trim().to_string()
        },
        version: None,
    })
}

fn spawn_stderr_reader(stderr: std::process::ChildStderr) -> mpsc::Receiver<String> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut reader = BufReader::new(stderr);
        let mut collected = String::new();
        let _ = Read::read_to_string(&mut reader, &mut collected);
        let _ = tx.send(collected);
    });
    rx
}

fn error_with_launcher_stderr(message: String, stderr_rx: &mpsc::Receiver<String>) -> String {
    let extra = stderr_rx
        .recv_timeout(Duration::from_secs(2))
        .unwrap_or_default();
    let extra = extra.trim();
    if extra.is_empty() {
        message
    } else {
        format!("{message}\n{extra}")
    }
}

fn spawn_launcher_lines(
    stdout: std::process::ChildStdout,
) -> mpsc::Receiver<Result<String, String>> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();
        loop {
            buf.clear();
            match reader.read_until(b'\n', &mut buf) {
                Ok(0) => break,
                Ok(_) => {
                    let line = String::from_utf8_lossy(&buf);
                    let trimmed = line.trim();
                    if trimmed.starts_with('{') && tx.send(Ok(trimmed.to_string())).is_err() {
                        break;
                    }
                }
                Err(error) => {
                    let _ = tx.send(Err(format!("Failed to read Camoufox launcher output: {error}")));
                    break;
                }
            }
        }
    });
    rx
}

fn first_launcher_line(
    lines: &mpsc::Receiver<Result<String, String>>,
    timeout: Duration,
) -> Result<String, String> {
    match lines.recv_timeout(timeout) {
        Ok(Ok(line)) if line.trim().is_empty() => Err("Camoufox launcher returned no output.".to_string()),
        Ok(Ok(line)) => Ok(line),
        Ok(Err(error)) => Err(error),
        Err(mpsc::RecvTimeoutError::Timeout) => Err(
            "Timed out waiting for Camoufox to open. Check Python/Camoufox setup and proxy.".to_string(),
        ),
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            Err("Camoufox launcher exited before reporting status.".to_string())
        }
    }
}

fn launch_result_from_response(
    parsed: PythonLaunchResponse,
    request: &BrowserSessionLaunchRequest,
    session_dir: &Path,
) -> Result<BrowserSessionLaunchResult, String> {
    if !parsed.ok {
        return Err(parsed
            .error
            .unwrap_or_else(|| "Camoufox launch failed.".to_string()));
    }

    Ok(BrowserSessionLaunchResult {
        session_id: parsed
            .session_id
            .unwrap_or_else(|| request.account_id.clone()),
        account_id: parsed
            .account_id
            .unwrap_or_else(|| request.account_id.clone()),
        browser_executable: parsed
            .browser_executable
            .unwrap_or_else(|| "camoufox".to_string()),
        session_data_dir: parsed
            .session_data_dir
            .unwrap_or_else(|| session_dir.display().to_string()),
        fingerprint_path: parsed
            .fingerprint_path
            .unwrap_or_else(|| session_dir.join("fingerprint.json").display().to_string()),
        proxy_label: parsed.proxy_label.or_else(|| {
            request
                .proxy_server
                .as_ref()
                .map(|value| mask_proxy_label(value))
        }),
        fingerprint_summary: parsed
            .fingerprint_summary
            .unwrap_or_else(|| "Camoufox session".to_string()),
        start_url: parsed.start_url.clone().or(request.start_url.clone()),
        cookies_persisted: parsed.cookies_persisted.unwrap_or(false),
    })
}

pub fn launch_browser_session(
    app: &AppHandle,
    registry: &BrowserSessionRegistry,
    request: BrowserSessionLaunchRequest,
) -> Result<BrowserSessionLaunchResult, String> {
    let session_id = registry_session_id(&request.account_id, request.session_key.as_deref());
    if session_already_open(app, registry, &session_id) {
        return Err(
            "A browser session is already open for this email. Close that window first.".to_string(),
        );
    }
    for legacy in &request.legacy_sessions {
        if session_already_open(app, registry, &legacy.account_id) {
            return Err(
                "Close the existing browser window for this email before opening the shared session."
                    .to_string(),
            );
        }
    }

    let session_dir = resolve_session_dir(
        app,
        &request.account_id,
        &request.account_label,
        request.session_key.as_deref(),
    )?;
    fs::create_dir_all(&session_dir).map_err(|error| error.to_string())?;
    let legacy_dirs = legacy_session_dirs(app, &request.legacy_sessions, &session_dir);

    let python = resolve_python_executable(app, request.python_path.as_deref());
    let script = launcher_script_path(app);
    if !script.exists() {
        return Err(format!(
            "Camoufox launcher not found at {}. Ensure scripts/camoufox is present.",
            script.display()
        ));
    }

    let payload = PythonLaunchPayload {
        account_id: session_id.clone(),
        session_dir: session_dir.display().to_string(),
        legacy_session_dirs: legacy_dirs,
        proxy_server: request.proxy_server.clone(),
        start_url: request.start_url.clone(),
        timezone: request.timezone.clone(),
        locale: request.locale.clone().or(Some("en-US".to_string())),
        automation: request.automation.clone(),
        entry_id: request.entry_id.clone(),
        login_email: request.login_email.clone(),
        login_password: request.login_password.clone(),
    };

    let payload_json =
        serde_json::to_string(&payload).map_err(|error| format!("Invalid launch payload: {error}"))?;

    let mut child = hidden_command(&python)
        .arg(&script)
        .arg("--request")
        .arg(&payload_json)
        .envs(python_env(app, &python))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| {
            format!(
                "Failed to start Camoufox launcher with {}: {error}. Install Camoufox: pip install -r requirements-camoufox.txt && python -m camoufox fetch",
                python.display()
            )
        })?;

    let stderr_rx = child.stderr.take().map(spawn_stderr_reader);

    let stdout = child
        .stdout
        .take()
        .ok_or("Camoufox launcher did not expose stdout.")?;
    let lines = spawn_launcher_lines(stdout);
    let line = match first_launcher_line(&lines, Duration::from_secs(45)) {
        Ok(line) => line,
        Err(message) => {
            let _ = child.kill();
            return Err(match &stderr_rx {
                Some(rx) => error_with_launcher_stderr(message, rx),
                None => message,
            });
        }
    };

    if let Ok(parsed) = serde_json::from_str::<PythonLaunchResponse>(line.trim()) {
        if !parsed.ok {
            let _ = child.kill();
            return launch_result_from_response(parsed, &request, &session_dir);
        }
        if parsed.started.unwrap_or(false) {
            registry.register(session_id.clone(), child.id());
            watch_browser_session(app.clone(), registry.clone(), session_id, child, lines);
            return launch_result_from_response(parsed, &request, &session_dir);
        }
        let _ = child.kill();
        return launch_result_from_response(parsed, &request, &session_dir);
    }

    let _ = child.kill();
    Err(match &stderr_rx {
        Some(rx) => error_with_launcher_stderr(
            format!("Camoufox launcher returned invalid JSON: {}", line.trim()),
            rx,
        ),
        None => format!("Camoufox launcher returned invalid JSON: {}", line.trim()),
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetCancelFetchRequest {
    pub account_id: String,
    pub account_label: String,
    #[serde(default)]
    pub session_key: Option<String>,
    #[serde(default)]
    pub legacy_sessions: Vec<LegacyBrowserSessionRef>,
    pub email: String,
    pub order_ids: Vec<String>,
    pub proxy_server: Option<String>,
    pub timezone: Option<String>,
    pub locale: Option<String>,
    pub python_path: Option<String>,
    pub allow_login: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TargetCancelOrderResult {
    pub order_id: String,
    pub cancel_reason: Option<String>,
    pub http_status: Option<u16>,
    pub needs_login: Option<bool>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TargetCancelFetchResult {
    pub ok: bool,
    pub needs_login: Option<bool>,
    pub logged_in: Option<bool>,
    pub used_login: Option<bool>,
    pub error: Option<String>,
    pub message: Option<String>,
    pub orders: Vec<TargetCancelOrderResult>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TargetCancelProgress {
    pub account_id: String,
    pub event: String,
    pub message: Option<String>,
    pub email: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PythonCancelPayload {
    email: String,
    session_dir: String,
    #[serde(default)]
    legacy_session_dirs: Vec<String>,
    order_ids: Vec<String>,
    proxy_server: Option<String>,
    timezone: Option<String>,
    locale: Option<String>,
    allow_login: bool,
}

fn emit_cancel_progress(app: &AppHandle, progress: TargetCancelProgress) {
    let _ = app.emit("target-cancel-progress", progress);
}

fn parse_cancel_order(value: &serde_json::Value) -> Option<TargetCancelOrderResult> {
    let order_id = value
        .get("orderId")
        .and_then(|item| item.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    Some(TargetCancelOrderResult {
        order_id: order_id.to_string(),
        cancel_reason: value
            .get("cancelReason")
            .and_then(|item| item.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
        http_status: value.get("httpStatus").and_then(|item| item.as_u64()).map(|value| value as u16),
        needs_login: value.get("needsLogin").and_then(|item| item.as_bool()),
        error: value
            .get("error")
            .and_then(|item| item.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
    })
}

fn parse_cancel_result(value: &serde_json::Value) -> TargetCancelFetchResult {
    let orders = value
        .get("orders")
        .and_then(|item| item.as_array())
        .map(|items| items.iter().filter_map(parse_cancel_order).collect())
        .unwrap_or_default();
    TargetCancelFetchResult {
        ok: value.get("ok").and_then(|item| item.as_bool()).unwrap_or(false),
        needs_login: value.get("needsLogin").and_then(|item| item.as_bool()),
        logged_in: value.get("loggedIn").and_then(|item| item.as_bool()),
        used_login: value.get("usedLogin").and_then(|item| item.as_bool()),
        error: value
            .get("error")
            .and_then(|item| item.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
        message: value
            .get("message")
            .and_then(|item| item.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
        orders,
    }
}

pub fn submit_target_cancel_otp(
    app: &AppHandle,
    account_id: String,
    account_label: String,
    code: String,
    session_key: Option<String>,
) -> Result<(), String> {
    let trimmed = code.trim();
    if trimmed.is_empty() {
        return Err("Sign-in code is empty.".to_string());
    }
    let dir = resolve_session_dir(app, &account_id, &account_label, session_key.as_deref())?;
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    fs::write(dir.join("otp-code.txt"), trimmed).map_err(|error| error.to_string())
}

pub fn fetch_target_cancel_reasons(
    app: &AppHandle,
    request: TargetCancelFetchRequest,
) -> Result<TargetCancelFetchResult, String> {
    let session_dir = resolve_session_dir(
        app,
        &request.account_id,
        &request.account_label,
        request.session_key.as_deref(),
    )?;
    fs::create_dir_all(&session_dir).map_err(|error| error.to_string())?;
    let legacy_dirs = legacy_session_dirs(app, &request.legacy_sessions, &session_dir);

    let python = resolve_python_executable(app, request.python_path.as_deref());
    let script = cancel_script_path(app);
    if !script.exists() {
        return Err(format!(
            "Target cancel script not found at {}.",
            script.display()
        ));
    }

    let order_ids: Vec<String> = request
        .order_ids
        .iter()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .collect();
    if order_ids.is_empty() {
        return Err("No Target order numbers were provided.".to_string());
    }

    let payload = PythonCancelPayload {
        email: request.email.clone(),
        session_dir: session_dir.display().to_string(),
        legacy_session_dirs: legacy_dirs,
        order_ids,
        proxy_server: request.proxy_server.clone(),
        timezone: request.timezone.clone(),
        locale: request.locale.clone().or(Some("en-US".to_string())),
        allow_login: request.allow_login.unwrap_or(true),
    };
    let payload_json =
        serde_json::to_string(&payload).map_err(|error| format!("Invalid fetch payload: {error}"))?;

    let mut child = hidden_command(&python)
        .arg(&script)
        .arg("--request")
        .arg(&payload_json)
        .envs(python_env(app, &python))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| {
            format!(
                "Failed to start Target cancel fetch with {}: {error}",
                python.display()
            )
        })?;

    if let Some(stderr) = child.stderr.take() {
        thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut buffer = Vec::new();
            let _ = Read::read_to_end(&mut reader, &mut buffer);
        });
    }

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture Target cancel fetch output.".to_string())?;
    let reader = BufReader::new(stdout);
    let mut last_result: Option<TargetCancelFetchResult> = None;
    let deadline = std::time::Instant::now() + Duration::from_secs(360);

    for line in reader.lines() {
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            return Err("Timed out waiting for Target cancel reasons.".to_string());
        }
        let Ok(line) = line else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };
        let event = value
            .get("event")
            .and_then(|item| item.as_str())
            .unwrap_or("");
        match event {
            "status" => {
                emit_cancel_progress(
                    app,
                    TargetCancelProgress {
                        account_id: request.account_id.clone(),
                        event: "status".to_string(),
                        message: value
                            .get("message")
                            .and_then(|item| item.as_str())
                            .map(str::to_string),
                        email: Some(request.email.clone()),
                    },
                );
            }
            "need_otp" => {
                emit_cancel_progress(
                    app,
                    TargetCancelProgress {
                        account_id: request.account_id.clone(),
                        event: "need_otp".to_string(),
                        message: Some("Waiting for the Target email sign-in code.".to_string()),
                        email: value
                            .get("email")
                            .and_then(|item| item.as_str())
                            .map(str::to_string)
                            .or_else(|| Some(request.email.clone())),
                    },
                );
            }
            "result" => {
                last_result = Some(parse_cancel_result(&value));
            }
            _ => {}
        }
    }

    let _ = child.wait();
    last_result.ok_or_else(|| "Target cancel fetch exited without a result.".to_string())
}

pub fn crawl_seventeen_track(app: &AppHandle, url: &str) -> Result<(u16, String), String> {
    crawl_tracking_script(app, track_script_path(app), url, "17track")
}

pub fn crawl_ups_track(app: &AppHandle, url: &str) -> Result<(u16, String), String> {
    crawl_tracking_script(app, ups_track_script_path(app), url, "UPS")
}

fn crawl_tracking_script(
    app: &AppHandle,
    script: PathBuf,
    url: &str,
    label: &str,
) -> Result<(u16, String), String> {
    let python = resolve_python_executable(app, None);
    if !script.exists() {
        return Err(format!(
            "{label} crawl script not found at {}.",
            script.display()
        ));
    }

    let payload_json = serde_json::json!({ "url": url }).to_string();
    let mut child = hidden_command(&python)
        .arg(&script)
        .arg("--request")
        .arg(&payload_json)
        .envs(python_env(app, &python))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| {
            format!(
                "Failed to start {label} crawl with {}: {error}",
                python.display()
            )
        })?;

    if let Some(stderr) = child.stderr.take() {
        thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut buffer = Vec::new();
            let _ = Read::read_to_end(&mut reader, &mut buffer);
        });
    }

    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| format!("Failed to capture {label} crawl output."))?;
    let mut output = Vec::new();
    let deadline = std::time::Instant::now() + Duration::from_secs(90);
    loop {
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            return Err(format!("Timed out waiting for {label} crawl."));
        }
        match child.try_wait() {
            Ok(Some(_)) => {
                let _ = stdout.read_to_end(&mut output);
                break;
            }
            Ok(None) => thread::sleep(Duration::from_millis(80)),
            Err(error) => return Err(error.to_string()),
        }
    }

    let raw = String::from_utf8_lossy(&output);
    let parsed = serde_json::from_str::<serde_json::Value>(raw.trim())
        .ok()
        .or_else(|| {
            raw.lines()
                .rev()
                .find_map(|line| serde_json::from_str(line.trim()).ok())
        })
        .ok_or_else(|| format!("{label} crawl returned invalid JSON."))?;
    let status = parsed
        .get("status")
        .and_then(|value| value.as_u64())
        .unwrap_or(0) as u16;
    let mut text = parsed
        .get("text")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .to_string();
    if text.len() > 250_000 {
        text.truncate(250_000);
    }
    Ok((status, text))
}
