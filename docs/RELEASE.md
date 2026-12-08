# Release, Signing & Auto-Updater Setup

DB Explorer uses GitHub Actions ([.github/workflows/release.yml](../.github/workflows/release.yml)) to build signed installers for **Windows (`x64`)** and **macOS (`arm64` + `x64`)** along with signed Tauri auto-updater manifests (`latest.json`).

## 1. Tauri Auto-Updater Keypair

Generate a signing keypair once locally:

```bash
pnpm tauri signer generate -w ~/.tauri/db-explorer.key
```

Add these GitHub repository secrets (**Settings → Secrets and variables → Actions**):

| Secret | Value |
| :--- | :--- |
| `TAURI_SIGNING_PRIVATE_KEY` | Contents of `~/.tauri/db-explorer.key` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Password you chose when generating the key |
| `TAURI_UPDATER_PUBKEY` | Contents of `~/.tauri/db-explorer.key.pub` |

When `TAURI_UPDATER_PUBKEY` is present, the release workflow automatically enables `createUpdaterArtifacts` and configures `latest.json` on GitHub Releases.

## 2. macOS Signing & Apple Notarization

The `.NET 10` sidecar requires the Hardened Runtime JIT entitlements already configured in [src-tauri/entitlements.plist](../src-tauri/entitlements.plist).

| Secret | Value |
| :--- | :--- |
| `APPLE_CERTIFICATE` | Base64-encoded `.p12` Developer ID Application certificate |
| `APPLE_CERTIFICATE_PASSWORD` | Password for the `.p12` file |
| `APPLE_SIGNING_IDENTITY` | e.g. `Developer ID Application: Your Name (TEAMID)` |
| `APPLE_ID` | Apple Developer account email |
| `APPLE_PASSWORD` | App-specific password from `appleid.apple.com` |
| `APPLE_TEAM_ID` | 10-character Apple Team ID |

## 3. Windows Code Signing

| Secret | Value |
| :--- | :--- |
| `WINDOWS_CERTIFICATE` | Base64-encoded `.pfx` Authenticode certificate |
| `WINDOWS_CERTIFICATE_PASSWORD` | Password for the `.pfx` file |

When `WINDOWS_CERTIFICATE` is set, the Windows release job imports the `.pfx` into `Cert:\CurrentUser\My`, extracts its thumbprint, removes the temporary `.pfx` file, and merges `bundle.windows.certificateThumbprint` (SHA-256 + DigiCert timestamping) into `tauri.ci.overlay.json` for `tauri-action`.

*(For Azure Trusted Signing or EV hardware tokens, replace the certificate import step with Tauri's `bundle.windows.signCommand` hook.)*

## 4. Cutting a Release

1. Bump `"version"` in `package.json` and `src-tauri/tauri.conf.json`.
2. Push a version tag:
   ```bash
   git tag v0.1.0
   git push origin v0.1.0
   ```
3. Review the draft GitHub Release created by `release.yml` and publish it.
