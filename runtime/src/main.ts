import { loadConfig } from "./config";
import { startDaemon } from "./daemon";

const config = loadConfig();
const daemon = await startDaemon(config);

for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void daemon.shutdown());

// A daemon that dies on a detached rejection takes the whole session with it and leaves no trace: on 2026-11-28 13:06 it
// vanished in the middle of a shelter_and_lock recovery with an empty stderr. Log what happened instead of disappearing —
// a broken task is already reported as failed by the engine, and the tick loop is independent of it.
process.on("unhandledRejection", (reason) => {
  const text = reason instanceof Error ? reason.stack ?? reason.message : String(reason);
  console.error(`[pz-agent] unhandledRejection: ${text}`);
});
process.on("uncaughtException", (error) => {
  console.error(`[pz-agent] uncaughtException: ${error.stack ?? error.message}`);
});
