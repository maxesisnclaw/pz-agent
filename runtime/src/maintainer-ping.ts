import { silentLog, type LogFn } from "./infra";

/**
 * "Come and take a look" doorbell: a content-free signal to whoever maintains this install.
 *
 * The brain presses it through `submit_plan.ping_maintainer`; nothing it could say travels with it. The request is one
 * standard Intake POST (`text` is the fixed word "ping"), throttled by a cooldown so a chat spamming the idea cannot
 * flood the receiver. Everything here is optional: no `PZ_PING_URL` = the press is only logged. The bearer token goes
 * into the Authorization header and nowhere else (never a log line, never the status).
 */

export interface PingConfig {
  /** Intake endpoint (`PZ_PING_URL`); null = the doorbell only logs. */
  url: string | null;
  /** Routing tag the receiver files the signal under (`PZ_PING_TAG`). */
  tag: string;
  /** Optional bearer token (`PZ_PING_TOKEN`). */
  token: string | null;
  /** Minimum gap between two sent signals (`PZ_PING_COOLDOWN_SEC`, seconds in the env, ms here). */
  cooldownMs: number;
}

export const DEFAULT_PING_TAG = "pz-agent:ping";
export const DEFAULT_PING_COOLDOWN_SEC = 600;
export const PING_TIMEOUT_MS = 5_000;

export function loadPingConfig(read: (key: string) => string | undefined): PingConfig {
  const text = (key: string): string | null => {
    const value = read(key)?.trim();
    return value ? value : null;
  };
  const seconds = Number(text("PZ_PING_COOLDOWN_SEC") ?? DEFAULT_PING_COOLDOWN_SEC);
  return {
    url: text("PZ_PING_URL"),
    tag: text("PZ_PING_TAG") ?? DEFAULT_PING_TAG,
    token: text("PZ_PING_TOKEN"),
    cooldownMs: Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : DEFAULT_PING_COOLDOWN_SEC * 1000,
  };
}

/** What `/control/status` shows (no url, no tag, no token). */
export interface MaintainerPingStatus {
  enabled: boolean;
  /** Presses that passed the cooldown (sent, or only logged when no url is set). */
  count: number;
  lastAt: number | null;
  cooldownSec: number;
}

export type PingOutcome = "cooldown" | "no_url" | "sent";

/**
 * Who rings and what they say. The brain's own press passes nothing (fixed `ping`), so nothing it could write ever leaves
 * the install; only the daemon's evolution monitor fills this in, with a numeric report it generated itself.
 */
export interface PingOverride {
  senderId?: string;
  senderName?: string;
  text?: string;
  /** Skip the 10-minute L2 cooldown (the monitor has its own six-generation window). */
  bypassCooldown?: boolean;
}

export const DEFAULT_SENDER = { id: "pz-l2", name: "PZ L2" } as const;

export interface MaintainerPingDeps {
  config: PingConfig;
  /** Conversation target of the signal: the live room id, or `singleplayer` when there is none. */
  roomId: () => number | string | null;
  log?: LogFn;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
}

export class MaintainerPing {
  private count = 0;
  private lastAt: number | null = null;
  private seq = 0;
  private readonly log: LogFn;
  private readonly fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  private readonly now: () => number;

  constructor(private readonly deps: MaintainerPingDeps) {
    this.log = deps.log ?? silentLog;
    this.fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
    this.now = deps.now ?? (() => Date.now());
  }

  /** Presses the doorbell. Never throws and never waits for the network: the HTTP exchange runs in the background. */
  trigger(override?: PingOverride): PingOutcome {
    const at = this.now();
    const { config } = this.deps;
    if (!override?.bypassCooldown && this.lastAt !== null && at - this.lastAt < config.cooldownMs) {
      this.log("maintainer_ping", { sent: false, outcome: "cooldown", retryInMs: config.cooldownMs - (at - this.lastAt) });
      return "cooldown";
    }
    this.lastAt = at;
    this.count += 1;
    if (!config.url) {
      this.log("maintainer_ping", { sent: false, outcome: "no_url" });
      return "no_url";
    }
    void this.send(config.url, at, override);
    return "sent";
  }

  status(): MaintainerPingStatus {
    return { enabled: this.deps.config.url !== null, count: this.count, lastAt: this.lastAt, cooldownSec: Math.round(this.deps.config.cooldownMs / 1000) };
  }

  private async send(url: string, at: number, override?: PingOverride): Promise<void> {
    const { config } = this.deps;
    const room = this.deps.roomId();
    this.seq += 1;
    const text = override?.text?.trim() ? override.text.trim().slice(0, 400) : "ping";
    const body = {
      source: "pz-agent",
      tag: config.tag,
      messageId: `pz-ping-${at}-${this.seq}`,
      occurredAt: at,
      conversation: { type: "live", targetId: room === null || room === "" ? "singleplayer" : String(room), displayName: "PZ Live" },
      sender: { id: override?.senderId ?? DEFAULT_SENDER.id, name: override?.senderName ?? DEFAULT_SENDER.name },
      kind: "text",
      text,
    };
    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(config.token ? { Authorization: "Bearer " + config.token } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(PING_TIMEOUT_MS),
      });
      this.log("maintainer_ping", { sent: true, outcome: response.ok ? "ok" : "http_error", status: response.status, messageId: body.messageId });
    } catch (error) {
      // only the error class: a fetch message may quote the url
      this.log("maintainer_ping", { sent: true, outcome: "failed", error: error instanceof Error ? error.name : "error", messageId: body.messageId });
    }
  }
}
