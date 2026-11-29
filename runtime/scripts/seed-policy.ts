/**
 * Writes data/policy.json for the current character: defaults + a JSON patch file, with `"safehouse": "here"`
 * resolved from the live /state. Run it while the daemon is stopped (a running daemon hot-reloads the file anyway).
 * Usage: bun run scripts/seed-policy.ts <patch.json>
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BridgeClient } from "../src/bridge-client";
import { loadConfig } from "../src/config";
import { PolicyStore } from "../src/policy";

const config = loadConfig();
const patch = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as Record<string, unknown>;
if (patch.safehouse === "here") {
  const state = await new BridgeClient({ baseUrl: config.bridgeUrl }).state();
  patch.safehouse = { name: "厨房安全屋", x: state.x, y: state.y, z: state.z, radius: 5 };
}
const store = new PolicyStore(join(config.dataDir, "policy.json"));
const change = store.replace(patch, "seed");
console.log(JSON.stringify({ version: change.next.version, safehouse: change.next.safehouse, curfew: change.next.curfew }));
store.close();
