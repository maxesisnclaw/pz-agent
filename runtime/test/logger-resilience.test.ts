/**
 * soak-061: an external reader holding runtime.jsonl made `appendFileSync` throw EBUSY inside the logger, and that escaped
 * as an unhandledRejection from the plan loop and the L2 main loop. A log write must never throw.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../src/infra";

describe("createLogger", () => {
  test("a failing file write (the path is a directory, so appendFileSync throws) never throws", () => {
    const dir = mkdtempSync(join(tmpdir(), "pz-logger-"));
    try {
      const file = join(dir, "logs", "runtime.jsonl");
      mkdirSync(file, { recursive: true });
      const log = createLogger(file, false);
      expect(() => log("plan_start", { n: 1 })).not.toThrow();
      expect(() => log("plan_end")).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an unserializable payload does not throw either, and a healthy file still receives lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "pz-logger-"));
    try {
      const file = join(dir, "logs", "runtime.jsonl");
      const log = createLogger(file, false);
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      expect(() => log("bad", cyclic)).not.toThrow();
      log("ok", { a: 1 });
      const lines = readFileSync(file, "utf8").trim().split("\n");
      expect(lines.length).toBe(2);
      expect(JSON.parse(lines[1]!).event).toBe("ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
