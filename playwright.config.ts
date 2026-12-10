
import { defineConfig } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const appUrl = 'http://127.0.0.1:5174';
const enginePort = '5152';
let isolatedData = process.env.DBEXPLORER_E2E_DATA_DIR;
if (!isolatedData && process.env.TEST_WORKER_INDEX === undefined) {
  isolatedData = mkdtempSync(join(tmpdir(), 'dbexplorer-e2e-'));
  process.env.DBEXPLORER_E2E_DATA_DIR = isolatedData;
  const dirToClean = isolatedData;
  process.once('exit', () => {
    try {
      rmSync(dirToClean, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup if the OS still holds a file handle briefly.
    }
  });
}

export default defineConfig({
  testDir: './tests/e2e',
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  use: { baseURL: appUrl, trace: 'retain-on-failure' },
  webServer: [
    {
      command: 'dotnet run --project engine/DbExplorer.Engine/DbExplorer.Engine.csproj --no-launch-profile -- --dev',
      url: `http://127.0.0.1:${enginePort}/api/health`,
      env: { DBEXPLORER_PORT: enginePort, DBEXPLORER_DEV_DATA_DIR: isolatedData ?? '' },
      timeout: 120_000,
    },
    {
      command: 'pnpm dev:ui --host 127.0.0.1 --port 5174',
      url: appUrl,
      env: { DBEXPLORER_PORT: enginePort },
      timeout: 45_000,
    },
  ],
});