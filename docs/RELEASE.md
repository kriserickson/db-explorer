# Release, Signing & Auto-Updater Setup

DB Explorer uses GitHub Actions ([.github/workflows/release.yml](../.github/workflows/release.yml)) to build signed installers for **Windows (`x64`)** and **macOS (Apple silicon)** along with signed Tauri auto-updater manifests (`latest.json`).

## 1. Tauri Auto-Updater Keypair

Generate a signing keypair once locally:

```bash
pnpm tauri signer generate -w ~/.tauri/db-explorer.key
```

Add these GitHub repository secrets (**Settings → Secrets and variables → Actions**):

| Secret / Variable | Value |
| :--- | :--- |
| `TAURI_SIGNING_PRIVATE_KEY` | Contents of `~/.tauri/db-explorer.key` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Password you chose when generating the key |
| `TAURI_UPDATER_PUBKEY` | Contents of `~/.tauri/db-explorer.key.pub` |
| `TAURI_UPDATER_ENDPOINT` *(required for private repos)* | Public `https://` URL serving `latest.json` and signed updater artifacts (e.g., S3/R2/CDN or a public releases mirror repo), since installed clients call `check()` without GitHub credentials |

When `TAURI_UPDATER_PUBKEY` and an accessible feed URL are available (`TAURI_UPDATER_ENDPOINT`, or GitHub Releases automatically when the repository is public), the release workflow enables `createUpdaterArtifacts` and configures the updater endpoint. On private repositories without `TAURI_UPDATER_ENDPOINT`, the updater remains safely disabled so installed builds do not point at an inaccessible private release URL.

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

With a Developer ID certificate and notarization credentials configured, Tauri signs the app and engine and staples Apple's notarization ticket. The release job verifies the app inside the finished DMG before uploading it to GitHub.

When no Apple certificate or signing identity is configured, the macOS job uses ad-hoc signing (`APPLE_SIGNING_IDENTITY=-`). This gives the complete app bundle a valid signature, including the C# sidecar. Gatekeeper may still require users to approve the app in **System Settings → Privacy & Security → Open Anyway**. Developer ID signing and notarization are required for normal distribution through GitHub downloads.

For a local ad-hoc signed macOS build, use:

```bash
APPLE_SIGNING_IDENTITY=- pnpm tauri:build --target aarch64-apple-darwin
```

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
