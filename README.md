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

Set the environment label and read-only policy in connection settings. Selecting **Production** enables read-only mode by default. Read-only mode accepts single SELECT statements and blocks app write actions. SQL Server users can pair the app guard with a database login that has only read permissions.

Right-click a database and choose **Compare Schemas** to compare visible tables and views with another database of the same provider. Review source and target DDL and open additive migration SQL in the target console. Changes to existing types and constraints and removal of target-only objects require manual review. The preview performs no database writes.

Right-click a table and choose **Import CSV**. Choose a UTF-8 comma-delimited file, map fields, and validate the preview. Import supports up to 5 MB and 10,000 data rows per file. Inserts run in a transaction, with database constraints checked when importing.

For pageable query results, **Filters** applies column conditions on the server before paging. **Search this page** searches the rows already loaded. A foreign-key link opens the referenced row in a separate console when the result includes all columns in the key.

Use **Explain** in the SQL editor to inspect the estimated plan for a single SELECT. Database and table context menus offer an **ER Diagram**. The database menu also offers **Sessions and Locks**, with manual or five-second refresh. Monitoring visibility follows the database account's permissions. SQLite shows DB Explorer's local sessions.

On a writable Development or Test connection, right-click a table and choose **Generate Test Data**. Preview up to 200 seeded rows and check the destination before inserting. The generator reuses existing parent keys where possible and leaves database-generated values to the database.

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

## Diagnostic Logs

Choose **Help → Open Log Folder** in the desktop app to find the logs. The engine records startup, API route outcomes and timings, database error codes, and frontend error categories. Entries omit SQL text, result values, credentials, connection addresses, and raw exception messages.

A new log starts each Monday UTC or when the current file reaches 100 MB. The app keeps up to seven files for each of the last seven weeks.

## Tests

`pnpm test` runs the frontend unit and store tests. `dotnet test engine/DbExplorer.slnx` runs the engine suite.

```bash
pnpm exec playwright install chromium
pnpm test:e2e
```

The Playwright suite runs against a real SQLite project in an isolated local engine. It is also part of pull request CI.

## CI / Release

See [.github/workflows/release.yml](.github/workflows/release.yml) for automated Windows (x64) and macOS (Apple silicon) builds.
