# Contributing to DB Explorer

Start with the [user guide](README.md#help) for a walkthrough of the app. The [architecture notes](ARCHITECTURE.md) describe how the React, TypeScript and Monaco frontend, Tauri desktop shell and C# engine fit together.

## Run in a browser

Use Node.js 22, pnpm 10 and the [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0) to match CI. Browser development runs the UI and engine without Rust. From the repository root, run

```bash
pnpm install
pnpm dev
```

Open `http://localhost:5173`. A sample SQLite project (`Sample Store`) is seeded automatically so you can test schema browsing, inline grid editing, file history diffs, and AI context immediately.

## Run and build the desktop app

Install Node.js, pnpm, the [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0), and Rust via [rustup.rs](https://rustup.rs/). On macOS, install the Xcode Command Line Tools (`xcode-select --install`). On Windows, install the Visual Studio C++ Build Tools and WebView2 (already present on Windows 11).

```bash
pnpm install
pnpm tauri:dev
```

Both `pnpm tauri:dev` and `pnpm tauri:build` publish the C# engine before running Tauri. If you use `pnpm tauri dev` directly, run `pnpm build:sidecar` first.

## Diagnostic logs

Choose **Help → Open Log Folder** in the desktop app to find the logs. The engine records startup, API route outcomes and timings, database error codes, and frontend error categories. Entries omit SQL text, result values, credentials, connection addresses, and raw exception messages.

A new log starts each Monday UTC or when the current file reaches 100 MB. The app keeps up to seven files for each of the last seven weeks.

## Test your changes

Run these checks from the repository root. The browser tests start an isolated engine and Vite server on ports 5152 and 5174.

```bash
pnpm test
pnpm test:engine
pnpm build:ui
pnpm exec playwright install chromium
pnpm test:e2e
```

- `pnpm test` covers the frontend and workspace store. `pnpm test:engine` covers the C# engine. `pnpm test:all` runs both.
- `pnpm build:ui` type-checks TypeScript and builds the production UI.
- Playwright exercises the app against SQLite. Use the desktop build to verify native menus, window behavior and installer changes.
- For Rust changes, run `pnpm build:sidecar` and then `cargo check --locked --manifest-path src-tauri/Cargo.toml` after building the UI.

## Submit a change

Describe the problem, the expected behavior and the checks you ran. Include the operating system and database provider for platform-specific issues. Use sample data in reproductions and remove credentials, private queries and customer details from logs and screenshots.

See the [CI workflow](.github/workflows/ci.yml) for pull request checks. The [release workflow](.github/workflows/release.yml) builds Windows x64 and macOS Apple silicon packages. The [release guide](docs/RELEASE.md) covers signing and updater configuration.
