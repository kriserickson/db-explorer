use std::sync::Mutex;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use keyring::Entry;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use tauri::{Manager, State};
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
}

struct UpdaterState {
    enabled: bool,
}

#[tauri::command]
fn get_engine_connection(state: State<EngineState>) -> EngineConnection {
    state.connection.clone()
}

#[tauri::command]
fn is_updater_enabled(state: State<UpdaterState>) -> bool {
    state.enabled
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

fn load_or_create_vault_key() -> String {
    let entry = Entry::new("dev.dbexplorer.app", "vault-master-key");
    if let Ok(entry) = entry {
        if let Ok(existing) = entry.get_password() {
            return existing;
        }
        let mut raw = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut raw);
        let encoded = STANDARD.encode(raw);
        let _ = entry.set_password(&encoded);
        return encoded;
    }

    let mut raw = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut raw);
    STANDARD.encode(raw)
}

fn generate_session_token() -> String {
    let mut raw = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut raw);
    STANDARD.encode(raw)
}

pub fn run() {
    let context = tauri::generate_context!();
    let updater_enabled = has_valid_updater_config(context.config().plugins.0.get("updater"));

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .manage(UpdaterState {
            enabled: updater_enabled,
        });

    if updater_enabled {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    builder
        .setup(|app| {
            let session_token = generate_session_token();
            let vault_master_key = load_or_create_vault_key();

            let sidecar_cmd = app
                .shell()
                .sidecar("db-explorer-engine")
                .expect("Failed to locate C# sidecar binary (run pnpm build:sidecar first)");

            let (mut rx, mut child) = sidecar_cmd
                .spawn()
                .expect("Failed to spawn C# sidecar process");

            let handshake = serde_json::json!({
                "sessionToken": session_token,
                "vaultMasterKey": vault_master_key
            });
            let line = format!("{}\n", handshake);
            child
                .write(line.as_bytes())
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
                panic!("C# sidecar exited before announcing readiness");
            });

            app.manage(EngineState {
                connection: EngineConnection {
                    base_url: format!("http://127.0.0.1:{}", port),
                    session_token,
                },
                child: Mutex::new(Some(child)),
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_engine_connection,
            is_updater_enabled
        ])
        .build(context)
        .expect("error while building Tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<EngineState>() {
                    if let Ok(mut guard) = state.child.lock() {
                        if let Some(child) = guard.take() {
                            let _ = child.kill();
                        }
                    }
                }
            }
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
