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

#[tauri::command]
fn get_engine_connection(state: State<EngineState>) -> EngineConnection {
    state.connection.clone()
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
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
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
        .invoke_handler(tauri::generate_handler![get_engine_connection])
        .build(tauri::generate_context!())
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
