#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const crateDir = path.join(repoRoot, "native", "nomsod-capture");

const args = new Set(process.argv.slice(2));
const runTests = args.has("--test");
const checkOnly = args.has("--check");
const noCopy = args.has("--no-copy");

if (!existsSync(path.join(crateDir, "Cargo.toml"))) {
  console.error(`nomsod-capture crate not found at: ${crateDir}`);
  process.exit(1);
}

const platformDir =
  process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
const binName = process.platform === "win32" ? "nomsod-capture.exe" : "nomsod-capture";

const env = { ...process.env };
if (process.platform === "darwin" && !env.MACOSX_DEPLOYMENT_TARGET) {
  // ScreenCaptureKit requires macOS 12.3+
  env.MACOSX_DEPLOYMENT_TARGET = "12.3";
}

function runCargo(cargoArgs) {
  console.log(`[build:capture-helper] cargo ${cargoArgs.join(" ")} (${platformDir})`);
  const res = spawnSync("cargo", cargoArgs, {
    cwd: crateDir,
    env,
    stdio: "inherit"
  });
  if (res.error) {
    console.error(`[build:capture-helper] Failed to launch cargo: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

if (checkOnly) {
  runCargo(["check"]);
  process.exit(0);
}

if (runTests) {
  runCargo(["test"]);
}

runCargo(["build", "--release"]);

const releaseBin = path.join(crateDir, "target", "release", binName);
if (!existsSync(releaseBin)) {
  console.error(`[build:capture-helper] Expected release binary not found: ${releaseBin}`);
  process.exit(1);
}

let bundledPath = null;
if (!noCopy) {
  const destDir = path.join(repoRoot, "build", platformDir);
  mkdirSync(destDir, { recursive: true });
  bundledPath = path.join(destDir, binName);
  copyFileSync(releaseBin, bundledPath);
}

const stat = statSync(releaseBin);
const sha256 = createHash("sha256").update(readFileSync(releaseBin)).digest("hex");
console.log(
  JSON.stringify(
    {
      ok: true,
      platform: process.platform,
      arch: process.arch,
      releaseBinary: releaseBin,
      ...(bundledPath ? { bundledBinary: bundledPath } : {}),
      bytes: stat.size,
      sizeKB: Math.round((stat.size / 1024) * 10) / 10,
      sha256
    },
    null,
    2
  )
);
