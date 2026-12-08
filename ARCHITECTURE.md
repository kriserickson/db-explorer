# DB Explorer — Architecture Specification

Cross-platform (Windows & macOS) database IDE built with **Tauri v2 (thin Rust shell)** + **C# (.NET 10) Sidecar Engine** + **React + TypeScript + Monaco**.

## Process Topology

```text
[React + TS + Monaco + Editable Grid]  ──HTTP/JSON + SSE──▶  [C# .NET 10 Sidecar: DbExplorer.Engine]
            (Tauri WebView)            (127.0.0.1:<port>)     • DB Providers (SQL Server/LocalDB/Azure SQL,
                   ▲                                            PostgreSQL, MySQL/MariaDB, Firebird, SQLite)
           Tauri IPC (thin)                                   • Grid Edit Engine (GetColumnSchema + Tx)
                   │                                          • SSH.NET Reference-Counted Tunnel Manager
          [Tauri Rust Shell]  ──── spawns + stdin ─────────▶  • Local SQLite (File History, Schema Cache, Vault)
                                                              • AI Assistant Service (3-Tier Exposure)
```

## Security Handshake

1. Tauri generates a per-launch 256-bit `sessionToken` and loads/creates a single `vaultMasterKey` in the OS Keychain (macOS Keychain / Windows Credential Manager).
2. Tauri spawns `DbExplorer.Engine` and sends `{"sessionToken":"...","vaultMasterKey":"..."}` over **stdin** (never CLI args).
3. Sidecar binds `127.0.0.1:0` and prints `{"port":<port>,"ready":true}` to stdout.
4. React calls Tauri's `get_engine_connection` command and authenticates every request with `Authorization: Bearer <sessionToken>`.
5. Sidecar monitors stdin EOF so it shuts down cleanly if the UI exits or crashes.

## Storage Layout

- **Project directory (human-readable & Git-friendly):**
  - `<project>/queries/**/*.sql` — real SQL files on disk
  - `<project>/.dbproj/project.json` — friendly file names, tags, default connections, SSH profiles, and secret references (never plaintext passwords)
- **App local SQLite (`%AppData%/DbExplorer/dbexplorer.sqlite` or `~/Library/Application Support/DbExplorer/dbexplorer.sqlite`):**
  - `vault_secrets` — AES-256-GCM encrypted passwords, SSH passphrases, and AI API keys
  - `file_history` — compressed snapshots on `save`, `execute`, `pre_ai_edit`, and `manual` labels
  - `schema_cache` — cached table/view/column/key metadata for fast autocomplete and AI tools
  - `query_runs` — execution audit log

## Supported Databases

| Engine | Driver | Highlights |
| :--- | :--- | :--- |
| SQL Server / LocalDB / Azure SQL | `Microsoft.Data.SqlClient` | TCP, Named Pipes, `(localdb)\MSSQLLocalDB`, Windows Auth, Entra ID |
| PostgreSQL | `Npgsql` | Full column schema metadata, query cancellation |
| MySQL / MariaDB | `MySqlConnector` | Fast async MIT driver |
| Firebird (2.x–5.x) | `FirebirdSql.Data.FirebirdClient` | 100% pure managed C# (no `fbclient` native DLL) |
| SQLite | `Microsoft.Data.Sqlite` | File & in-memory databases |

## AI Context Exposure Tiers

1. **Schema Only (Default):** Dialect + local cached table/column/FK definitions only. No row data leaves the machine.
2. **Schema + Diagnostics:** Adds query error messages and `EXPLAIN` plans.
3. **Read-Only Sampling (Opt-in):** Allows capped `SELECT` probes only after explicit user confirmation.
