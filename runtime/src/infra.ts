import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface Clock {
  now(): number;
  /** Resolves after `ms`, or rejects with an AbortError when the signal fires first. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export class AbortedError extends Error {
  constructor(message = "aborted") {
    super(message);
    this.name = "AbortedError";
  }
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new AbortedError());
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new AbortedError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  },
};

export type LogFn = (event: string, data?: Record<string, unknown>) => void;

export const silentLog: LogFn = () => {};

/**
 * One JSON line: the time and the event name come first and are never overwritten. A payload key that collides with them
 * (`plan_wake_l2` carries the plan's own `event`, and spreading it over the entry made the top-level name read
 * "zombie_2plus" instead of "plan_wake_l2" all through the soak-r3 log) is kept under `data_<key>`.
 */
export function logLine(event: string, data: Record<string, unknown> = {}): string {
  const entry: Record<string, unknown> = { t: new Date().toISOString(), event };
  for (const [key, value] of Object.entries(data)) entry[key === "event" || key === "t" ? `data_${key}` : key] = value;
  return JSON.stringify(entry);
}

/**
 * JSON-lines logger: every entry is appended to `file` and mirrored to the console. Logging never throws: on Windows an
 * external reader (tail, an editor, an antivirus scan) can hold the file and `appendFileSync` fails with EBUSY, which
 * used to surface as an unhandledRejection out of the plan loop / the L2 main loop (soak-061). The write is retried once
 * and then dropped; the console mirror still carries the line.
 */
export function createLogger(file: string | null, mirror = true): LogFn {
  if (file) {
    try {
      mkdirSync(dirname(file), { recursive: true });
    } catch {
      /* the appends below are individually guarded */
    }
  }
  return (event, data = {}) => {
    let line: string;
    try {
      line = logLine(event, data);
    } catch {
      line = JSON.stringify({ t: new Date().toISOString(), event, log_error: "unserializable payload" });
    }
    if (file) {
      try {
        appendFileSync(file, `${line}\n`, "utf8");
      } catch {
        try {
          appendFileSync(file, `${line}\n`, "utf8");
        } catch {
          /* a log line is never worth a crash */
        }
      }
    }
    if (mirror) {
      try {
        console.log(line);
      } catch {
        /* a closed stdout is not a reason to stop either */
      }
    }
  };
}

/**
 * Failure ledger for automatic recoveries (eat/drink/bandage/shelter…): a failed key backs off exponentially, so a
 * recovery that cannot work never turns into a tight loop, and repeated failures can be escalated exactly once.
 */
export class CooldownLedger {
  private readonly entries = new Map<string, { failures: number; readyAt: number; escalated: boolean }>();

  constructor(
    private readonly now: () => number,
    private readonly baseMs = 20_000,
    private readonly maxMs = 10 * 60_000,
  ) {}

  ready(key: string): boolean {
    const entry = this.entries.get(key);
    return !entry || this.now() >= entry.readyAt;
  }

  failures(key: string): number {
    return this.entries.get(key)?.failures ?? 0;
  }

  /** Records a failure and returns the number of consecutive failures. */
  fail(key: string): number {
    const entry = this.entries.get(key) ?? { failures: 0, readyAt: 0, escalated: false };
    entry.failures += 1;
    entry.readyAt = this.now() + Math.min(this.maxMs, this.baseMs * 2 ** (entry.failures - 1));
    this.entries.set(key, entry);
    return entry.failures;
  }

  succeed(key: string): void {
    this.entries.delete(key);
  }

  /** True the first time it is called after failures reached `threshold`; false afterwards until the key succeeds. */
  shouldEscalate(key: string, threshold: number): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.failures < threshold || entry.escalated) return false;
    entry.escalated = true;
    return true;
  }

  snapshot(): Record<string, { failures: number; retryInMs: number }> {
    const now = this.now();
    return Object.fromEntries([...this.entries].map(([key, entry]) => [key, { failures: entry.failures, retryInMs: Math.max(0, entry.readyAt - now) }]));
  }
}
