#!/usr/bin/env node
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const builtEntry = path.resolve(here, "../../dist/mini/kksm2-cli.js");

if (!existsSync(builtEntry)) {
  process.stderr.write(
    "Error: dist/mini/kksm2-cli.js not found. Run `npm run build` first (or use `npm run mini:cli -- <args>`).\n"
  );
  process.exit(1);
}

const { runKksm2Cli } = await import(pathToFileURL(builtEntry).href);
const code = await runKksm2Cli(process.argv.slice(2));
process.exitCode = code;
