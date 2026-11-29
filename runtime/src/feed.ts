/**
 * The structured conversation feed the control surface shows: what people say in the game's public chat (`pub`), the
 * assistant's short action briefs (`assistant`) and what the owner typed in to redirect it (`user`).
 */
export type FeedKind = "pub" | "assistant" | "user";

export interface FeedItem {
  id: number;
  /** ISO timestamp. */
  at: string;
  kind: FeedKind;
  text: string;
  /** Who spoke, for `pub` lines. */
  author?: string;
  /** Public lines said by the character itself. */
  own?: boolean;
  /** What an `assistant` line is: a task start/end brief, a decision with its reason, or a system note (pause, logout). */
  tag?: "task" | "decision" | "system";
}

export type FeedListener = (item: FeedItem) => void;

const MAX_ITEMS = 300;

export class FeedLog {
  private readonly items: FeedItem[] = [];
  private readonly listeners = new Set<FeedListener>();
  private nextId = 1;

  constructor(private readonly now: () => Date = () => new Date()) {}

  push(kind: FeedKind, text: string, extra: { author?: string; own?: boolean; tag?: FeedItem["tag"] } = {}): FeedItem {
    const item: FeedItem = { id: this.nextId++, at: this.now().toISOString(), kind, text: text.trim(), ...extra };
    this.items.push(item);
    if (this.items.length > MAX_ITEMS) this.items.splice(0, this.items.length - MAX_ITEMS);
    for (const listener of this.listeners) listener(item);
    return item;
  }

  /** Id of the newest item (0 when the feed is empty). */
  get lastId(): number {
    return this.nextId - 1;
  }

  /** Newest `count` items, oldest first. */
  recent(count = 100): FeedItem[] {
    return this.items.slice(-count);
  }

  /** Items after `id` (for clients that reconnect). */
  since(id: number): FeedItem[] {
    return this.items.filter((item) => item.id > id);
  }

  onPush(listener: FeedListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
