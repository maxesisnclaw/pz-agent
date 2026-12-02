/**
 * The little lines at the bottom-left of the stream: `+1 断线钳`, `关上大门`, `包扎伤口`, `击杀僵尸 +2`.
 *
 * One log per daemon. Every line is short plain Chinese (no engine words, no object keys), carries a monotonically
 * rising id so the page can tell a new line from an old one, and lives for a few seconds: the page keeps the newest five
 * on screen, brightens the newest, and fades the rest out on its own clock. The log only keeps the last 12 seconds, so a
 * late client never receives a stale pile.
 */

export type ToastKind = "gain" | "act" | "warn";

export interface ActionToast {
  id: number;
  text: string;
  kind: ToastKind;
  /** Real time, ms. */
  at: number;
}

/** How long a line stays in the log (the page removes it earlier: 3.5 s bright, fully gone by 5.5 s). */
export const TOAST_KEEP_MS = 12_000;
/** The log never holds more than this many lines, however busy the seconds are. */
export const TOAST_MAX = 12;
/** At most this many lines are drawn at once (newest first). */
export const TOAST_SHOWN = 5;

const clean = (text: string): string => text.replace(/\s+/g, " ").trim();

/** A ring buffer of the last few seconds of small actions. */
export class ActionToastLog {
  private nextId = 1;
  private items: ActionToast[] = [];

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** Adds one line; an empty one is dropped. Returns it (with its id) so callers can log or test it. */
  push(text: string, kind: ToastKind = "act", at?: number): ActionToast | null {
    const words = clean(text);
    if (!words) return null;
    const toast: ActionToast = { id: this.nextId++, text: words, kind, at: at ?? this.now() };
    this.items = [...this.items.filter((item) => toast.at - item.at <= TOAST_KEEP_MS), toast].slice(-TOAST_MAX);
    return toast;
  }

  /** The lines still alive at `at`, newest first, at most {@link TOAST_SHOWN}. */
  view(at: number = this.now()): ActionToast[] {
    return this.items
      .filter((item) => at - item.at <= TOAST_KEEP_MS && at >= item.at - 1_000)
      .slice(-TOAST_SHOWN)
      .reverse();
  }

  /** Everything the log holds, oldest first (for tests and the control page). */
  all(): ActionToast[] {
    return [...this.items];
  }

  clear(): void {
    this.items = [];
  }
}

/** One carried thing, as much of it as a toast needs. */
export interface GainedItem {
  name: string;
}

/**
 * `+1 断线钳`, `+2 碎布条`: what the pack gained, by name, at most three lines. More kinds than that are summed into one
 * `+N 件物资` so a full container cannot flood the screen.
 */
export function gainToasts(gained: readonly GainedItem[], limit = 3): string[] {
  const counts = new Map<string, number>();
  for (const item of gained) {
    const name = clean(item.name);
    if (!name) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh"));
  const shown = sorted.slice(0, Math.max(1, limit));
  const rest = sorted.slice(shown.length).reduce((sum, [, count]) => sum + count, 0);
  const lines = shown.map(([name, count]) => `+${count} ${name}`);
  if (rest > 0) lines.push(`+${rest} 件物资`);
  return lines;
}

/** `存入 3 件物资`; zero is nothing to say. */
export function storeToast(count: number): string | null {
  return count > 0 ? `存入 ${count} 件物资` : null;
}

/** `穿上皮鞋` / `背上窗帘布挎包` / `换上断线钳`. */
export function equipToast(verb: "穿" | "背" | "换", name: string): string {
  const thing = clean(name) || "装备";
  return verb === "穿" ? `穿上${thing}` : verb === "背" ? `背上${thing}` : `换上${thing}`;
}

/** The door/window ops in the viewer's words. */
const DOOR_WORDS: Record<string, string> = {
  open: "打开门",
  close: "关上门",
  lock: "锁上门",
  unlock: "打开锁",
  curtain_close: "拉上窗帘",
  curtain_open: "拉开窗帘",
};

export function doorToast(op: string): string {
  return DOOR_WORDS[op] ?? "动了动门";
}

/** `包扎伤口` / `拔出碎玻璃` / `换上干净绷带` / `拆掉旧绷带`: the most specific thing a treatment did. */
export function medicalToast(eased: string | null | undefined): string {
  const said = eased ?? "";
  if (said.includes("玻璃")) return "拔出碎玻璃";
  if (said.includes("脏绷带")) return "换上干净绷带";
  if (said.includes("旧绷带")) return "拆掉旧绷带";
  return "包扎伤口";
}

/** `击杀僵尸 +1`. */
export function killToast(count: number): string | null {
  return count > 0 ? `击杀僵尸 +${count}` : null;
}

/** The helicopter alarm line (warn tone). */
export const HELICOPTER_TOAST = "直升机逼近，进屋隐蔽";
