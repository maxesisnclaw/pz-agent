import type { ChatMessage } from "./bridge-types";

/**
 * The game's own system lines (the server's "Welcome to Project Zomboid" and the like) arrive in the chat log under the
 * author "Server" or with no author at all. They are not teammates: they never reach the public-chat feed, the stream
 * pages or the assistant as something to answer.
 */
const SYSTEM_AUTHORS = new Set(["server", "system", "服务器", "系统"]);
const SYSTEM_TEXT = /^\s*welcome to project zomboid\b/i;

export function isSystemChat(message: Pick<ChatMessage, "author" | "text">): boolean {
  const author = (message.author ?? "").trim().toLowerCase();
  if (author === "" || SYSTEM_AUTHORS.has(author)) return true;
  return SYSTEM_TEXT.test(message.text ?? "");
}

/** The same author saying the same thing on the same channel within this many ms is one line (the log can repeat it). */
export const CHAT_DUPLICATE_WINDOW_MS = 5_000;

export class ChatDeduper {
  private readonly seen = new Map<string, number>();

  constructor(private readonly windowMs = CHAT_DUPLICATE_WINDOW_MS) {}

  /** True when this message repeats one accepted a moment ago; a fresh one is remembered. */
  isDuplicate(message: Pick<ChatMessage, "channel" | "author" | "text">, at: number): boolean {
    const key = `${message.channel}\u0000${(message.author ?? "").trim().toLowerCase()}\u0000${(message.text ?? "").trim()}`;
    const last = this.seen.get(key);
    this.seen.set(key, at);
    if (this.seen.size > 200) for (const [oldKey, when] of this.seen) if (at - when > this.windowMs) this.seen.delete(oldKey);
    return last !== undefined && at - last <= this.windowMs;
  }
}
