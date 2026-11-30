import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LogFn } from "./infra";

/**
 * The version card of the stream overlay: what changed in this build, in the viewer's words (`runtime/changelog.json`, newest
 * release first). The daemon reads it once when it starts; `startedAt` is that moment, which the page counts the card's
 * schedule from (up for the first 25 s, then 20 s of every 15 minutes), so a hot update shows it again.
 */

export interface ChangelogRelease {
  version: string;
  /** `12/01`, as the card prints it. */
  date: string;
  /** The big lines of the card: one or two plain sentences. */
  items: string[];
  /** One line about this release, shown under the next one as the recap of "the last version". */
  summary: string;
}

/** What `broadcast.changelog` carries to the overlay. */
export interface ChangelogView {
  version: string;
  date: string;
  items: string[];
  prev?: { version: string; summary: string };
  startedAt: number;
}

export const MAX_ITEMS = 3;
export const DEFAULT_CHANGELOG_FILE = join(import.meta.dir, "..", "changelog.json");

const text = (value: unknown, max: number): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, max) : null);

function release(value: unknown): ChangelogRelease | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  const version = text(raw.version, 16);
  const date = text(raw.date, 16);
  const items = Array.isArray(raw.items) ? raw.items.map((item) => text(item, 60)).filter((item): item is string => item !== null).slice(0, MAX_ITEMS) : [];
  if (!version || !date || items.length === 0) return null;
  return { version, date, items, summary: text(raw.summary, 60) ?? items.join("，") };
}

/** The card for a changelog file's text: the newest release, and the one before it as the recap. Null when there is nothing readable. */
export function parseChangelog(source: string, startedAt: number): ChangelogView | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return null;
  }
  const list = typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { releases?: unknown }).releases) ? ((parsed as { releases: unknown[] }).releases ?? []) : [];
  const releases = list.map(release).filter((entry): entry is ChangelogRelease => entry !== null);
  const [current, previous] = releases;
  if (!current) return null;
  return {
    version: current.version,
    date: current.date,
    items: current.items,
    ...(previous ? { prev: { version: previous.version, summary: previous.summary } } : {}),
    startedAt,
  };
}

/** Reads `changelog.json` (daemon start). A missing or damaged file is no card, never a stopped daemon. */
export function loadChangelog(file: string = DEFAULT_CHANGELOG_FILE, startedAt: number = Date.now(), log?: LogFn): ChangelogView | null {
  try {
    if (!existsSync(file)) return null;
    const view = parseChangelog(readFileSync(file, "utf8"), startedAt);
    log?.("changelog_loaded", { version: view?.version ?? null, items: view?.items.length ?? 0 });
    return view;
  } catch (error) {
    log?.("changelog_unreadable", { error: (error as Error).message });
    return null;
  }
}
