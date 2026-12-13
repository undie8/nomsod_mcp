import { loadAgentDotEnv } from "./env.js";
import { installFileLogging } from "./logging.js";

const { file: envFile, isolatedMiniEnv, strippedKeys } = await loadAgentDotEnv();
const logFile = installFileLogging("agent");

console.log("[bootstrap] role=agent-guardian");
console.log(`[bootstrap] cwd=${process.cwd()}`);
console.log(`[bootstrap] env=${envFile || "(none)"}`);
if (isolatedMiniEnv && strippedKeys.length > 0) {
  console.log(`[bootstrap] isolated mini env (cleared ${strippedKeys.length} inherited NOMSOD_* vars)`);
}
console.log(`[bootstrap] log=${logFile}`);

await import("../agent/main.js");
