# DB Explorer

Cross-platform (Windows & macOS) database explorer built with **Tauri v2**, a **C# (.NET 10) Sidecar Engine**, and **React + TypeScript + Monaco**.

## Features Scaffolded

- **Project-based SQL files** with friendly display names stored cleanly alongside `.dbproj/project.json`
- **Local SQL File History & Diffs** (right-click any SQL file → *History & Diffs…* → side-by-side Monaco Diff + Revert)
- **5 Database Providers in C#:**
  - **SQL Server / LocalDB / Azure SQL** (`Microsoft.Data.SqlClient`)
  - **PostgreSQL** (`Npgsql`)
  - **MySQL / MariaDB** (`MySqlConnector`)
  - **Firebird 2.x–5.x** (`FirebirdSql.Data.FirebirdClient`, pure managed)
  - **SQLite** (`Microsoft.Data.Sqlite`)
- **SSH Tunneling** (`SSH.NET` reference-counted local port forwarding)
- **DataGrip-Style Editable Results Grid** (inline cell editing, dirty highlighting, Preview SQL & transactional Apply)
- **Database-Aware AI Assistant** with 3 explicit Context Exposure tiers (`SchemaOnly`, `SchemaAndDiagnostics`, `ReadOnlySampling`)

## Database Explorer Actions

Double-click a table or choose **Select All Rows** to open its console. The table menu also offers **Show DDL**, **Script Table As**, and table design. The designer opens its SQL in a console for review.

Use the database context menu to choose a transfer. For SQLite and Firebird, right-click the connection row.

| Provider | Format | Requirements |
| --- | --- | --- |
| SQLite | SQLite database file | Import replaces the selected database contents. |
| PostgreSQL | Custom-format archive | `pg_dump` and `pg_restore` on PATH. Import into an existing database as the connected role. Source ownership and grants are omitted. |
| MySQL / MariaDB | SQL dump | The corresponding MySQL or MariaDB command-line tools on PATH. Import runs against the selected database. |
| Firebird | `.fbk` | `gbak` on PATH. Restore to a new database path or alias on the Firebird server. |
| SQL Server | `.bak` | A path accessible to the SQL Server service. Restore creates a new database. |
| Azure SQL Database | `.bacpac` | Import creates a new database on the Azure SQL server. |

On macOS, DB Explorer also checks standard Homebrew and Firebird installation paths for command-line tools.

An Azure SQL IP rejection can offer to add a server-level rule for that one IP. This uses the signed-in Azure CLI and checks the account's firewall write permission on the matching server.

## Quick Start (Browser Dev Mode — No Rust Needed Yet)

```bash
pnpm install
pnpm dev
```

Open `http://localhost:5173`. A sample SQLite project (`Sample Store`) is seeded automatically so you can test schema browsing, inline grid editing, file history diffs, and AI context immediately.

## Running & Building as a Native Tauri Desktop App

Install Node.js, pnpm, the [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0), and Rust via [rustup.rs](https://rustup.rs/). On macOS, install the Xcode Command Line Tools (`xcode-select --install`). On Windows, install the Visual Studio C++ Build Tools and WebView2 (already present on Windows 11).

```bash
pnpm install
pnpm tauri:dev
```

Both `pnpm tauri:dev` and `pnpm tauri:build` publish the C# engine before running Tauri. If you use `pnpm tauri dev` directly, run `pnpm build:sidecar` first.

## CI / Release

See [.github/workflows/release.yml](.github/workflows/release.yml) for automated Windows (x64) and macOS (Apple silicon) builds.
