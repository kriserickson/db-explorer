use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use keyring::Entry;
use rand::RngCore;
use serde::{Deserialize, Serialize};
#[cfg(target_os = "macos")]
use tauri::menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::{Emitter, Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EngineConnection {
    base_url: String,
    session_token: String,
}

#[derive(Deserialize)]
struct ReadySignal {
    port: u16,
    ready: bool,
}

struct EngineState {
    connection: EngineConnection,
    child: Mutex<Option<CommandChild>>,
    shutting_down: Arc<AtomicBool>,
}

#[derive(Default)]
struct CloseGuardState {
    allow_close: AtomicBool,
    close_in_progress: AtomicBool,
}

fn request_graceful_close(app: &tauri::AppHandle) -> bool {
    let state = app.state::<CloseGuardState>();
    if state.allow_close.load(Ordering::SeqCst) {
        return true;
    }

    let Some(window) = app.get_webview_window("main") else {
        state.allow_close.store(true, Ordering::SeqCst);
        return true;
    };

    if state
        .close_in_progress
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        if window.emit("app-close-requested", ()).is_err() {
            state.allow_close.store(true, Ordering::SeqCst);
            return true;
        }
        let app_handle = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(3500));
            let guard = app_handle.state::<CloseGuardState>();
            if !guard.allow_close.swap(true, Ordering::SeqCst) {
                app_handle.exit(0);
            }
        });
    }

    false
}

struct UpdaterState {
    enabled: bool,
}

#[cfg(target_os = "macos")]
struct ProjectMenuItems<R: tauri::Runtime> {
    new_connection: tauri::menu::MenuItem<R>,
    new_sql: tauri::menu::MenuItem<R>,
    open_sql: tauri::menu::MenuItem<R>,
}

#[tauri::command]
fn get_engine_connection(state: State<EngineState>) -> EngineConnection {
    state.connection.clone()
}

#[tauri::command]
fn is_updater_enabled(state: State<UpdaterState>) -> bool {
    state.enabled
}

#[tauri::command]
fn open_external_url(url: String, app: tauri::AppHandle) -> Result<(), String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://") {
        return Err("Only https:// URLs can be opened externally.".to_string());
    }
    app.opener()
        .open_url(trimmed, None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn open_log_folder_command(app: tauri::AppHandle) -> Result<(), String> {
    let directory = app.path().app_log_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
    app.opener()
        .open_path(directory.to_string_lossy(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn toggle_fullscreen(app: tauri::AppHandle) -> Result<bool, String> {
    let Some(window) = app.get_webview_window("main") else {
        return Err("Main window not found.".to_string());
    };
    let current = window.is_fullscreen().map_err(|e| e.to_string())?;
    let next = !current;
    window.set_fullscreen(next).map_err(|e| e.to_string())?;
    Ok(next)
}

#[tauri::command]
fn exit_app(app: tauri::AppHandle) {
    app.state::<CloseGuardState>().allow_close.store(true, Ordering::SeqCst);
    app.exit(0);
}

#[tauri::command]
fn confirm_app_close(app: tauri::AppHandle) {
    exit_app(app);
}

#[tauri::command]
fn reveal_in_file_explorer(path: String, app: tauri::AppHandle) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("A file or directory path is required.".into());
    }
    let target = Path::new(trimmed);
    if !target.exists() {
        return Err(format!("Path does not exist: {trimmed}"));
    }
    if target.is_dir() {
        app.opener().open_path(trimmed, None::<&str>)
    } else {
        app.opener().reveal_item_in_dir(trimmed)
    }
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn is_devtools_available() -> bool {
    cfg!(debug_assertions) && tauri::is_dev()
}

#[tauri::command]
fn set_project_menu_items_enabled(enabled: bool, app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if let Some(state) = app.try_state::<ProjectMenuItems<tauri::Wry>>() {
            state
                .new_connection
                .set_enabled(enabled)
                .map_err(|e| e.to_string())?;
            state
                .new_sql
                .set_enabled(enabled)
                .map_err(|e| e.to_string())?;
            state
                .open_sql
                .set_enabled(enabled)
                .map_err(|e| e.to_string())?;
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (enabled, app);
    Ok(())
}

#[tauri::command]
fn open_devtools(app: tauri::AppHandle) {
    #[cfg(debug_assertions)]
    if tauri::is_dev() {
        if let Some(window) = app.get_webview_window("main") {
            window.open_devtools();
        }
    }
    #[cfg(not(debug_assertions))]
    let _ = app;
}

fn has_valid_updater_config(updater_cfg: Option<&serde_json::Value>) -> bool {
    let Some(obj) = updater_cfg.and_then(|v| v.as_object()) else {
        return false;
    };
    let has_pubkey = obj
        .get("pubkey")
        .and_then(|v| v.as_str())
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    let has_endpoints = obj
        .get("endpoints")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .any(|e| e.as_str().map(|s| !s.trim().is_empty()).unwrap_or(false))
        })
        .unwrap_or(false);
    has_pubkey && has_endpoints
}

fn load_or_create_vault_key() -> keyring::Result<String> {
    let entry = Entry::new("dev.dbexplorer.app", "vault-master-key")?;
    match entry.get_password() {
        Ok(existing) => Ok(existing),
        Err(keyring::Error::NoEntry) => {
            let mut raw = [0u8; 32];
            rand::thread_rng().fill_bytes(&mut raw);
            let encoded = STANDARD.encode(raw);
            entry.set_password(&encoded)?;
            Ok(encoded)
        }
        Err(error) => Err(error),
    }
}

fn generate_session_token() -> String {
    let mut raw = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut raw);
    STANDARD.encode(raw)
}

fn record_desktop_failure(directory: &Path, event: &str) {
    // The engine owns the rolling logs. Keep the latest desktop failure even if the engine never started.
    if std::fs::create_dir_all(directory).is_ok() {
        let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
        let _ = std::fs::write(
            directory.join("desktop-failure.log"),
            format!("Unix time {}: {event}\n", timestamp.as_secs()),
        );
    }
}

#[cfg(target_os = "macos")]
fn open_log_folder(app: &tauri::AppHandle) {
    let result = (|| -> Result<(), Box<dyn std::error::Error>> {
        let directory = app.path().app_log_dir()?;
        std::fs::create_dir_all(&directory)?;
        app.opener().open_path(directory.to_string_lossy(), None::<&str>)?;
        Ok(())
    })();
    if let Err(error) = result {
        app.dialog()
            .message(format!("Could not open the log folder. {error}"))
            .title("DB Explorer")
            .kind(MessageDialogKind::Error)
            .show(|_| {});
    }
}

#[cfg(target_os = "macos")]
fn build_macos_app_menu<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> tauri::Result<(tauri::menu::Menu<R>, ProjectMenuItems<R>)> {
    let open_settings = MenuItemBuilder::with_id("open-settings", "Settings…").build(app)?;
    let app_menu = SubmenuBuilder::new(app, "DB Explorer")
        .about(None)
        .separator()
        .item(&open_settings)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;

    let new_sql = MenuItemBuilder::with_id("file-new", "New SQL File…")
        .enabled(false)
        .build(app)?;
    let new_scratch = MenuItemBuilder::with_id("file-new-scratch", "New Scratch Console").build(app)?;
    let open_sql = MenuItemBuilder::with_id("file-open", "Open SQL File…")
        .enabled(false)
        .build(app)?;
    let save_file = MenuItemBuilder::with_id("file-save", "Save").build(app)?;
    let close_tab = MenuItemBuilder::with_id("file-close-tab", "Close Tab").build(app)?;
    let manage_projects = MenuItemBuilder::with_id("project-manage", "Manage Projects…").build(app)?;
    let new_connection = MenuItemBuilder::with_id("connection-new", "New Connection…")
        .enabled(false)
        .build(app)?;

    let file_menu = SubmenuBuilder::new(app, "File")
        .item(&new_sql)
        .item(&new_scratch)
        .item(&open_sql)
        .separator()
        .item(&save_file)
        .item(&close_tab)
        .separator()
        .item(&manage_projects)
        .item(&new_connection)
        .build()?;

    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    let cmd_palette = MenuItemBuilder::with_id("view-command-palette", "Command Palette…").build(app)?;
    let toggle_sidebar = MenuItemBuilder::with_id("view-toggle-sidebar", "Toggle Left Sidebar").build(app)?;
    let toggle_results = MenuItemBuilder::with_id("view-toggle-results", "Toggle Results Panel").build(app)?;
    let toggle_ai = MenuItemBuilder::with_id("view-toggle-ai", "Toggle AI Assistant").build(app)?;
    let toggle_toolbar = MenuItemBuilder::with_id("view-toggle-toolbar", "Toggle Tab Button Bar").build(app)?;
    let reset_layout = MenuItemBuilder::with_id("view-reset-layout", "Reset Layout").build(app)?;

    let view_menu = SubmenuBuilder::new(app, "View")
        .item(&cmd_palette)
        .separator()
        .item(&toggle_sidebar)
        .item(&toggle_results)
        .item(&toggle_ai)
        .item(&toggle_toolbar)
        .separator()
        .item(&reset_layout)
        .separator()
        .fullscreen();
    #[cfg(debug_assertions)]
    let view_menu = if tauri::is_dev() {
        let devtools = MenuItemBuilder::with_id("view-devtools", "Open Developer Tools").build(app)?;
        view_menu.separator().item(&devtools)
    } else {
        view_menu
    };
    let view_menu = view_menu.build()?;

    let run_query = MenuItemBuilder::with_id("query-run", "Run Query").build(app)?;
    let cancel_query = MenuItemBuilder::with_id("query-cancel", "Cancel Running Query").build(app)?;
    let format_sql = MenuItemBuilder::with_id("query-format", "Format SQL").build(app)?;
    let query_menu = SubmenuBuilder::new(app, "Query")
        .item(&run_query)
        .item(&cancel_query)
        .separator()
        .item(&format_sql)
        .build()?;

    // Avoid predefined `.close_window()` because muda binds it to Cmd+W on macOS,
    // which would intercept Cmd+W before the webview can close the active SQL tab.
    let close_window = MenuItemBuilder::with_id("window-close", "Close Window")
        .accelerator("CmdOrCtrl+Shift+W")
        .build(app)?;
    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .separator()
        .item(&close_window)
        .build()?;

    let open_help = MenuItemBuilder::with_id("help-open", "DB Explorer Help…").build(app)?;
    let check_updates =
        MenuItemBuilder::with_id("help-check-updates", "Check for Updates…").build(app)?;
    let open_logs = MenuItemBuilder::with_id("open-log-folder", "Open Log Folder").build(app)?;
    let open_releases =
        MenuItemBuilder::with_id("help-releases", "View Releases on GitHub").build(app)?;
    let help_menu = SubmenuBuilder::new(app, "Help")
        .item(&open_help)
        .item(&check_updates)
        .separator()
        .item(&open_logs)
        .item(&open_releases)
        .build()?;

    let menu = MenuBuilder::new(app)
        .item(&app_menu)
        .item(&file_menu)
        .item(&edit_menu)
        .item(&view_menu)
        .item(&query_menu)
        .item(&window_menu)
        .item(&help_menu)
        .build()?;

    let project_items = ProjectMenuItems {
        new_connection,
        new_sql,
        open_sql,
    };
    Ok((menu, project_items))
}

pub fn run() {
    let mut context = tauri::generate_context!();
    for window in &mut context.config_mut().app.windows {
        window.devtools = Some(cfg!(debug_assertions) && tauri::is_dev());
    }
    let updater_enabled = has_valid_updater_config(context.config().plugins.0.get("updater"));

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .manage(CloseGuardState::default())
        .manage(UpdaterState {
            enabled: updater_enabled,
        });

    if updater_enabled {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    builder
        .setup(|app| {
            let log_dir = app.path().app_log_dir().ok();
            let record_failure = |event: &str| {
                if let Some(directory) = &log_dir {
                    record_desktop_failure(directory, event);
                }
            };
            #[cfg(target_os = "macos")]
            {
                let (menu, project_menu_items) = build_macos_app_menu(app.handle())?;
                app.set_menu(menu)?;
                app.manage(project_menu_items);
            }

            let session_token = generate_session_token();
            let vault_master_key = load_or_create_vault_key().map_err(|error| {
                record_failure("Desktop could not access the vault key");
                let message = format!(
                    "Could not access the DB Explorer vault key in the OS credential store: {error}"
                );
                app.dialog()
                    .message(&message)
                    .title("DB Explorer Startup Error")
                    .kind(MessageDialogKind::Error)
                    .blocking_show();
                std::io::Error::other(message)
            })?;

            let sidecar_cmd = app
                .shell()
                .sidecar("db-explorer-engine")
                .inspect_err(|_| record_failure("Desktop could not locate the engine"))
                .expect("Failed to locate C# sidecar binary (run pnpm build:sidecar first)")
                .env("DBEXPLORER_DESKTOP_VERSION", app.package_info().version.to_string());
            let sidecar_cmd = match &log_dir {
                Some(directory) => sidecar_cmd.env("DBEXPLORER_LOG_DIR", directory),
                None => sidecar_cmd,
            };

            let (mut rx, mut child) = sidecar_cmd
                .spawn()
                .inspect_err(|_| record_failure("Desktop could not spawn the engine"))
                .expect("Failed to spawn C# sidecar process");

            #[cfg(windows)]
            let parent_window_handle = app
                .get_webview_window("main")
                .and_then(|window| window.hwnd().ok())
                .map(|hwnd| hwnd.0 as isize as i64);
            #[cfg(not(windows))]
            let parent_window_handle: Option<i64> = None;

            let handshake = serde_json::json!({
                "sessionToken": session_token,
                "vaultMasterKey": vault_master_key,
                "parentWindowHandle": parent_window_handle
            });
            let line = format!("{}\n", handshake);
            child
                .write(line.as_bytes())
                .inspect_err(|_| record_failure("Desktop could not initialize the engine"))
                .expect("Failed to send handshake to C# sidecar");

            let port = tauri::async_runtime::block_on(async {
                while let Some(event) = rx.recv().await {
                    if let CommandEvent::Stdout(bytes) = event {
                        let text = String::from_utf8_lossy(&bytes);
                        for line in text.lines() {
                            if let Ok(sig) = serde_json::from_str::<ReadySignal>(line) {
                                if sig.ready {
                                    return sig.port;
                                }
                            }
                        }
                    }
                }
                record_failure("Engine exited before reporting readiness");
                panic!("C# sidecar exited before announcing readiness");
            });

            let shutting_down = Arc::new(AtomicBool::new(false));
            let shutdown_flag = Arc::clone(&shutting_down);
            tauri::async_runtime::spawn(async move {
                while let Some(event) = rx.recv().await {
                    if let CommandEvent::Terminated(payload) = event {
                        if !shutdown_flag.load(Ordering::Relaxed) {
                            if let Some(directory) = &log_dir {
                                record_desktop_failure(directory, &format!(
                                    "Engine exited unexpectedly (code {:?}, signal {:?})",
                                    payload.code, payload.signal,
                                ));
                            }
                        }
                        break;
                    }
                }
            });

            app.manage(EngineState {
                connection: EngineConnection {
                    base_url: format!("http://127.0.0.1:{}", port),
                    session_token,
                },
                child: Mutex::new(Some(child)),
                shutting_down,
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" && !request_graceful_close(window.app_handle()) {
                    api.prevent_close();
                }
            }
        })
        .on_menu_event(|app, event| {
            #[cfg(target_os = "macos")]
            {
                if event.id().as_ref() == "open-log-folder" {
                    open_log_folder(app);
                    return;
                }
                if event.id().as_ref() == "window-close" {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.close();
                    }
                    return;
                }
                #[cfg(debug_assertions)]
                if tauri::is_dev() && event.id().as_ref() == "view-devtools" {
                    if let Some(window) = app.get_webview_window("main") {
                        window.open_devtools();
                    }
                    return;
                }
                let _ = app.emit("menu-action", event.id().as_ref());
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (app, event);
        })
        .invoke_handler(tauri::generate_handler![
            get_engine_connection,
            is_updater_enabled,
            open_external_url,
            open_log_folder_command,
            toggle_fullscreen,
            exit_app,
            confirm_app_close,
            reveal_in_file_explorer,
            is_devtools_available,
            open_devtools,
            set_project_menu_items_enabled
        ])
        .build(context)
        .expect("error while building Tauri application")
        .run(|app_handle, event| match event {
            tauri::RunEvent::ExitRequested { api, .. } => {
                if !request_graceful_close(app_handle) {
                    api.prevent_exit();
                }
            }
            tauri::RunEvent::Exit => {
                if let Some(state) = app_handle.try_state::<EngineState>() {
                    state.shutting_down.store(true, Ordering::Relaxed);
                    if let Ok(mut guard) = state.child.lock() {
                        if let Some(child) = guard.take() {
                            let _ = child.kill();
                        }
                    }
                }
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::has_valid_updater_config;
    use serde_json::json;

    #[test]
    fn updater_config_requires_non_empty_pubkey_and_endpoints() {
        assert!(!has_valid_updater_config(None));
        assert!(!has_valid_updater_config(Some(&json!(null))));
        assert!(!has_valid_updater_config(Some(&json!({}))));
        assert!(!has_valid_updater_config(Some(&json!({ "pubkey": "   ", "endpoints": ["https://example.com/latest.json"] }))));
        assert!(!has_valid_updater_config(Some(&json!({ "pubkey": "dW50cnVzdGVk", "endpoints": [] }))));
        assert!(has_valid_updater_config(Some(&json!({
            "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ=",
            "endpoints": ["https://github.com/owner/repo/releases/latest/download/latest.json"]
        }))));
    }

    #[test]
    fn base_tauri_context_disables_updater_without_overlay() {
        let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        assert!(!has_valid_updater_config(
            context.config().plugins.0.get("updater")
        ));
    }
}
