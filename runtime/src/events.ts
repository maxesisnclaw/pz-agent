/** Events that wake the L2 brain. They are merged into one short text per run so the model is never re-entered per event. */

export type EventKind = "CHAT" | "TASK_DONE" | "TASK_ESCALATION" | "OPPORTUNITY" | "SPOT" | "POLICY_UPDATE" | "DIRECTIVE" | "DANMAKU" | "L0" | "HEARTBEAT" | "PLAN" | "HELICOPTER";

export interface L2Event {
  kind: EventKind;
  text: string;
  /** Bridge stateSeq at the moment the event was raised; lets Guarded Intent tell how stale L2's view is. */
  stateSeq: number;
  at: number;
  /** Events with the same key replace each other (only the latest is kept). */
  key?: string;
}

/** Order inside a batch: policy updates always trail, so the cached prefix of the conversation stays byte-identical. */
const TRAILING_KINDS: ReadonlySet<EventKind> = new Set(["POLICY_UPDATE"]);

export class EventQueue {
  private events: L2Event[] = [];
  private readonly listeners = new Set<() => void>();

  push(event: L2Event): void {
    if (event.key) this.events = this.events.filter((existing) => existing.key !== event.key);
    this.events.push(event);
    for (const listener of this.listeners) listener();
  }

  /** Called after every push; used to wake the brain loop. */
  onPush(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get size(): number {
    return this.events.length;
  }

  /** True when only idle heartbeats are waiting. */
  get onlyHeartbeats(): boolean {
    return this.events.length > 0 && this.events.every((event) => event.kind === "HEARTBEAT");
  }

  peek(): readonly L2Event[] {
    return this.events;
  }

  /** Throw away every waiting event of these kinds (a wake-up that a newer plan has already answered); returns how many went. */
  dropKinds(...kinds: EventKind[]): number {
    const before = this.events.length;
    this.events = this.events.filter((event) => !kinds.includes(event.kind));
    return before - this.events.length;
  }

  drain(): L2Event[] {
    const drained = this.events;
    this.events = [];
    return drained;
  }
}

export interface MergedBatch {
  text: string;
  stateSeq: number;
  count: number;
  kinds: EventKind[];
}

/** Merge drained events into the single user message handed to pi. Heartbeats are dropped when anything else is pending. */
export function mergeEvents(events: L2Event[]): MergedBatch | null {
  const real = events.filter((event) => event.kind !== "HEARTBEAT");
  const chosen = real.length > 0 ? real : events.slice(-1);
  if (chosen.length === 0) return null;
  const leading = chosen.filter((event) => !TRAILING_KINDS.has(event.kind));
  const trailing = chosen.filter((event) => TRAILING_KINDS.has(event.kind));
  const stateSeq = Math.max(...chosen.map((event) => event.stateSeq));
  const lines = [...leading, ...trailing].map((event) => `[${event.kind}] ${event.text}`);
  return { text: [`[EVENTS stateSeq=${stateSeq}]`, ...lines].join("\n"), stateSeq, count: chosen.length, kinds: chosen.map((event) => event.kind) };
}
