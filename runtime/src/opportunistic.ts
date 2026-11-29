import type { GameItem, WorldContainer } from "./bridge-types";
import { matchTreasure, matchesPattern, pinnedContainerKeys } from "./items";
import type { Policy, TreasureEntry, WishlistEntry } from "./policy";

/** Above this share of the carry limit L1 stops taking things and goes home. */
export const CARRY_LIMIT_RATIO = 0.75;

export interface ScanContext {
  /** Everything the character carries (bags included). */
  carried: GameItem[];
  weight: number;
  maxWeight: number;
  /** False while a zombie is near, during curfew, or when something else owns the action queue. */
  allowGrab: boolean;
  /** Standing in the safehouse: base storage is not "found loot", so nothing is auto-grabbed from it. */
  atBase: boolean;
}

export interface GrabCandidate {
  item: GameItem;
  container: WorldContainer;
  entry: WishlistEntry;
}

export interface OpportunityReport {
  item: GameItem;
  container: WorldContainer;
  entry: WishlistEntry;
  reason: "ask_l2" | "weight_full";
}

export interface SpotReport {
  item: GameItem;
  container: WorldContainer;
  treasure: TreasureEntry;
}

export interface ScanReport {
  grabs: GrabCandidate[];
  opportunities: OpportunityReport[];
  spots: SpotReport[];
}

/**
 * Zero-cost side scan: runs over container listings the engine already fetched, matching the wishlist and the
 * treasure filter. Reports each item at most once so L2 is not nagged about the same thing.
 */
export class OpportunisticScanner {
  private readonly reported = new Set<string>();

  constructor(private readonly policy: () => Policy) {}

  scan(containers: WorldContainer[], context: ScanContext): ScanReport {
    const policy = this.policy();
    const pinned = pinnedContainerKeys(policy);
    const report: ScanReport = { grabs: [], opportunities: [], spots: [] };
    const plannedByEntry = new Map<string, number>();
    let plannedWeight = 0;

    for (const container of containers) {
      if (pinned.has(container.containerKey) && context.atBase) continue;
      for (const item of container.items) {
        const treasure = matchTreasure(item, policy.treasureFilter);
        if (treasure && this.firstTime(`spot:${item.id}`)) report.spots.push({ item, container, treasure });

        const entry = policy.wishlist.find((candidate) => matchesPattern(item, candidate.match));
        if (!entry) continue;
        if (entry.mode === "ask_l2") {
          if (this.firstTime(`opp:${item.id}`)) report.opportunities.push({ item, container, entry, reason: "ask_l2" });
          continue;
        }
        const have = context.carried.filter((owned) => matchesPattern(owned, entry.match)).length + (plannedByEntry.get(entry.id) ?? 0);
        if (have >= entry.maxCount) continue;
        const fits = context.weight + plannedWeight + item.weight <= context.maxWeight * CARRY_LIMIT_RATIO;
        if (!fits) {
          if (this.firstTime(`opp:${item.id}`)) report.opportunities.push({ item, container, entry, reason: "weight_full" });
          continue;
        }
        if (!context.allowGrab || context.atBase) continue;
        report.grabs.push({ item, container, entry });
        plannedByEntry.set(entry.id, (plannedByEntry.get(entry.id) ?? 0) + 1);
        plannedWeight += item.weight;
      }
    }
    return report;
  }

  /** Marks something as handled (a grab that succeeded must not come back as an opportunity). */
  markHandled(itemId: number): void {
    this.reported.add(`opp:${itemId}`);
  }

  reset(): void {
    this.reported.clear();
  }

  private firstTime(key: string): boolean {
    if (this.reported.has(key)) return false;
    this.reported.add(key);
    return true;
  }
}

export function describeSpot(spot: SpotReport): string {
  return `${spot.treasure.label}: ${spot.item.name} in ${spot.container.type} @${Math.round(spot.container.x)},${Math.round(spot.container.y)} (${spot.container.containerKey})`;
}

export function describeOpportunity(report: OpportunityReport): string {
  const why = report.reason === "weight_full" ? "负重已超75%，没拿" : "心愿单(ask)";
  return `${report.item.name} in ${report.container.type} @${Math.round(report.container.x)},${Math.round(report.container.y)} (${report.container.containerKey}) — ${why}, wish=${report.entry.id}`;
}
