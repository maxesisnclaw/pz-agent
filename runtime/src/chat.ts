import type { BridgeApi } from "./bridge-types";
import { systemClock, type Clock } from "./infra";

export interface TypingConfig {
  /** Reaction time before the first keystroke. */
  baseMs: number;
  perCharMs: number;
  /** Random extra pause, 0..jitterMs. */
  jitterMs: number;
  /** A line never makes the player wait longer than this. */
  maxMs: number;
}

export const DEFAULT_TYPING: TypingConfig = { baseMs: 500, perCharMs: 170, jitterMs: 350, maxMs: 9_000 };

/** Natural typing delay for a chat line: reaction time + per-character time + jitter, counted in code points. */
export function typingDelayMs(text: string, config: TypingConfig = DEFAULT_TYPING, random: () => number = Math.random): number {
  const length = [...text].length;
  return Math.min(config.maxMs, Math.round(config.baseMs + length * config.perCharMs + random() * config.jitterMs));
}

export interface ChatSendResult {
  sent: boolean;
  delayMs: number;
  reason?: string;
}

/** The only way text reaches the public chat: typed with a human delay, and never while AI control is paused. */
export class ChatOutbox {
  constructor(
    private readonly bridge: BridgeApi,
    private readonly canAct: () => string | null,
    private readonly options: { typing?: TypingConfig; clock?: Clock; random?: () => number } = {},
  ) {}

  async say(text: string, channel: "all" | "say" | "shout" = "all"): Promise<ChatSendResult> {
    const line = text.trim();
    if (!line) return { sent: false, delayMs: 0, reason: "empty text" };
    const blocked = this.canAct();
    if (blocked) return { sent: false, delayMs: 0, reason: blocked };
    const delayMs = typingDelayMs(line, this.options.typing ?? DEFAULT_TYPING, this.options.random);
    await (this.options.clock ?? systemClock).sleep(delayMs);
    const stillBlocked = this.canAct();
    if (stillBlocked) return { sent: false, delayMs, reason: stillBlocked };
    await this.bridge.chat(channel, line);
    return { sent: true, delayMs };
  }
}
