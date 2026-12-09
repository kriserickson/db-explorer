import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const targetMap = {
  'win32-x64': { rid: 'win-x64', triple: 'x86_64-pc-windows-msvc', ext: '.exe' },
  'win32-arm64': { rid: 'win-arm64', triple: 'aarch64-pc-windows-msvc', ext: '.exe' },
  'darwin-arm64': { rid: 'osx-arm64', triple: 'aarch64-apple-darwin', ext: '' },
  'linux-x64': { rid: 'linux-x64', triple: 'x86_64-unknown-linux-gnu', ext: '' },
};

const key = process.env.SIDECAR_TARGET || `${process.platform}-${process.arch}`;
const target = targetMap[key];
if (!target) {
  console.error(`Unsupported sidecar target: ${key}`);
  process.exit(1);
}

const root = process.cwd();
const csproj = resolve(root, 'engine/DbExplorer.Engine/DbExplorer.Engine.csproj');
const publishDir = resolve(root, 'engine/DbExplorer.Engine/bin/publish', target.rid);
const outDir = resolve(root, 'src-tauri/binaries');

rmSync(publishDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

console.log(`Publishing C# sidecar for ${target.rid} (${target.triple})...`);
execFileSync(
  'dotnet',
  [
    'publish',
    csproj,
    '-c',
    'Release',
    '-r',
    target.rid,
    '--self-contained',
    'true',
    '-p:PublishSingleFile=true',
    // DacFx reads file version metadata from Assembly.Location during BACPAC export.
    '-p:IncludeAllContentForSelfExtract=true',
    '-p:DebugType=none',
    '-o',
    publishDir,
  ],
  { stdio: 'inherit' }
);

const srcBin = join(publishDir, `DbExplorer.Engine${target.ext}`);
const dstBin = join(outDir, `db-explorer-engine-${target.triple}${target.ext}`);
copyFileSync(srcBin, dstBin);
console.log(`Copied sidecar binary -> ${dstBin}`);
