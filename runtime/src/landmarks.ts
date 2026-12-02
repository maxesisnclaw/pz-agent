/**
 * The town around the safehouse, read from the map's own zone list.
 *
 * `objects.lua` is the game's per-map list of named zones (`{ name = "FireDept", type = "ZombiesType", x = …, y = … }`).
 * The zones a player cares about when planning a raid are the named ones — the fire station, the police station, the
 * doctor's office, a food market, the junkyard — and each of them is a handful of overlapping rectangles. This module
 * keeps only those, merges the rectangles of one place into one point (65 tiles is the width of a town block), and hands
 * back what is near the character, with the compass word and the straight-line distance in tiles.
 *
 * Nothing here reads the game: the text in, the landmarks out. The file itself is loaded once by `loadLandmarks()`.
 */

import { existsSync, readFileSync } from "node:fs";

/** The B42 map file this reads when `PZ_OBJECTS_LUA` is not set. */
export const DEFAULT_OBJECTS_LUA = "E:\\SteamLibrary\\steamapps\\common\\ProjectZomboid\\media\\maps\\Muldraugh, KY\\objects.lua";

export interface RawZone {
  name: string;
  type: string;
  x: number;
  y: number;
  z: number;
  width: number;
  height: number;
}

/** One kind of place worth walking to: what it is called, and what a survivor goes there for. */
export interface LandmarkKind {
  id: string;
  label: string;
  value: string;
  match: RegExp;
}

/**
 * The kinds, in the order a survivor wants them. `name` is what the map authors called the zone, so the match is on
 * the name and case-insensitive (`fire` is the fire station's parking lot, `FireDept` the building itself).
 */
export const LANDMARK_KINDS: readonly LandmarkKind[] = [
  { id: "fire", label: "消防局", value: "消防斧、防护服、撬棍", match: /fire/i },
  { id: "police", label: "警察局", value: "枪械弹药、警棍、防弹衣", match: /police/i },
  { id: "clinic", label: "诊所", value: "缝合针、绷带、止痛药与抗生素", match: /doctor|clinic|pharmacy|hospital/i },
  { id: "school", label: "学校", value: "大书包、图书杂志、食堂食物", match: /school/i },
  { id: "supermarket", label: "超市", value: "大量食物、罐头与水", match: /variousfoodmarket|grocery|supermarket|gigamart/i },
  { id: "hardware", label: "五金店", value: "撬棍、斧头、大锤、发电机工具", match: /hardware|toolstore|tools/i },
  { id: "gunstore", label: "枪店", value: "武器弹药与战术包", match: /gunstore|hunting/i },
  { id: "books", label: "书店/邮局", value: "技能书与发电机杂志", match: /bookstore|library|postal/i },
  { id: "gas", label: "加油站", value: "汽油桶与零食", match: /gasstorage|gasstation|fossil/i },
  { id: "junkyard", label: "废车场/汽修", value: "工具、千斤顶、电池与车钥匙", match: /junkyard|mechanic|autoshop/i },
  { id: "church", label: "教堂", value: "清静歇脚点", match: /church/i },
];

/** A place on the map, once its zones are merged. `x`/`y` are the centre in tiles. */
export interface Landmark {
  /** Stable id: the kind plus a running number within that kind (`fire-1`). */
  id: string;
  kind: string;
  name: string;
  value: string;
  x: number;
  y: number;
  /** How many named zones were merged into this point. */
  zones: number;
}

/** Two zones of one place are at most this far apart (the width of a town block). */
export const LANDMARK_CLUSTER_TILES = 65;

const ZONE = /\{\s*name\s*=\s*"([^"]*)"\s*,\s*type\s*=\s*"([^"]*)"\s*,\s*x\s*=\s*(-?\d+)\s*,\s*y\s*=\s*(-?\d+)\s*,\s*z\s*=\s*(-?\d+)\s*,\s*width\s*=\s*(\d+)\s*,\s*height\s*=\s*(\d+)/g;

/** Every named zone of the map, in file order. A file with none of the blocks (or no file) is an empty list, never a throw. */
export function parseObjectsLua(text: string): RawZone[] {
  const zones: RawZone[] = [];
  if (typeof text !== "string" || text === "") return zones;
  ZONE.lastIndex = 0;
  for (let match = ZONE.exec(text); match !== null; match = ZONE.exec(text)) {
    zones.push({
      name: match[1]!,
      type: match[2]!,
      x: Number(match[3]),
      y: Number(match[4]),
      z: Number(match[5]),
      width: Number(match[6]),
      height: Number(match[7]),
    });
  }
  return zones;
}

/** The kind a zone's name stands for, or null when it is not a place worth a trip. */
export function landmarkKindOf(name: string): LandmarkKind | null {
  if (!name) return null;
  for (const kind of LANDMARK_KINDS) {
    if (kind.match.test(name)) return kind;
  }
  return null;
}

const round1 = (value: number): number => Math.round(value * 10) / 10;

const centerOf = (zone: RawZone): { x: number; y: number } => ({ x: zone.x + zone.width / 2, y: zone.y + zone.height / 2 });

/**
 * The named zones merged into one point per place: same kind, centres within {@link LANDMARK_CLUSTER_TILES} of the
 * cluster's running centre. The order of the file decides which rectangle starts a cluster, so the result is stable
 * for one map file.
 */
export function extractLandmarks(zones: readonly RawZone[], opts: { clusterTiles?: number } = {}): Landmark[] {
  const reach = opts.clusterTiles ?? LANDMARK_CLUSTER_TILES;
  const groups = new Map<string, LandmarkKind>();
  const clusters: Array<{ kind: LandmarkKind; x: number; y: number; n: number }> = [];
  for (const zone of zones) {
    const kind = landmarkKindOf(zone.name);
    if (!kind) continue;
    groups.set(kind.id, kind);
    const center = centerOf(zone);
    // the nearest cluster of this kind whose centre is within reach takes the zone
    let best: (typeof clusters)[number] | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const cluster of clusters) {
      if (cluster.kind.id !== kind.id) continue;
      const dist = Math.hypot(cluster.x - center.x, cluster.y - center.y);
      if (dist <= reach && dist < bestDist) {
        best = cluster;
        bestDist = dist;
      }
    }
    if (best) {
      best.x = (best.x * best.n + center.x) / (best.n + 1);
      best.y = (best.y * best.n + center.y) / (best.n + 1);
      best.n += 1;
    } else {
      clusters.push({ kind, x: center.x, y: center.y, n: 1 });
    }
  }
  const counters = new Map<string, number>();
  return clusters.map((cluster) => {
    const index = (counters.get(cluster.kind.id) ?? 0) + 1;
    counters.set(cluster.kind.id, index);
    return {
      id: `${cluster.kind.id}-${index}`,
      kind: cluster.kind.id,
      name: cluster.kind.label,
      value: cluster.kind.value,
      x: round1(cluster.x),
      y: round1(cluster.y),
      zones: cluster.n,
    };
  });
}

/** The eight compass words, in the order `Math.atan2` walks them (east first, then clockwise). */
export const COMPASS_WORDS = ["东", "东南", "南", "西南", "西", "西北", "北", "东北"] as const;
export type CompassWord = (typeof COMPASS_WORDS)[number];

/**
 * The compass word from `from` to `to` in the game's own axes (y grows south). A point exactly north is 北 even when it
 * is also a little to the west: the sectors are 45° wide, centred on the eight words.
 */
export function compassFrom(from: { x: number; y: number }, to: { x: number; y: number }): CompassWord {
  const degrees = (Math.atan2(to.y - from.y, to.x - from.x) * 180) / Math.PI;
  const index = ((Math.round(degrees / 45) % 8) + 8) % 8;
  return COMPASS_WORDS[index]!;
}

export interface NearbyLandmark {
  landmark: Landmark;
  /** Straight-line distance in tiles, one decimal. */
  distance: number;
  /** `西南` — where the place is from the character. */
  direction: CompassWord;
}

/**
 * The nearest landmarks of `landmarks` to `(x, y)`, nearest first: at most `limit` (6), and nothing farther than
 * `maxDist` tiles (400) when it is given.
 */
export function nearbyLandmarks(
  landmarks: readonly Landmark[],
  x: number,
  y: number,
  opts: { maxDist?: number; limit?: number } = {},
): NearbyLandmark[] {
  const limit = Math.max(1, opts.limit ?? 6);
  const maxDist = opts.maxDist ?? 400;
  return landmarks
    .map((landmark) => ({ landmark, distance: Math.hypot(landmark.x - x, landmark.y - y) }))
    .filter((entry) => entry.distance <= maxDist)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, limit)
    .map((entry) => ({ landmark: entry.landmark, distance: round1(entry.distance), direction: compassFrom({ x, y }, entry.landmark) }));
}

/** `去消防局拿消防斧（目标 2075,6246，西南 174 格）` reads as `西南 174 格` on the screen. */
export function directionText(near: Pick<NearbyLandmark, "direction" | "distance">): string {
  return `${near.direction} ${Math.round(near.distance)} 格`;
}

/** The map's own zone list from `PZ_OBJECTS_LUA` (or the default path); an empty list when it is not there. */
export function loadLandmarks(file: string | undefined = process.env.PZ_OBJECTS_LUA || DEFAULT_OBJECTS_LUA): Landmark[] {
  try {
    if (!file || !existsSync(file)) return [];
    const zones = parseObjectsLua(readFileSync(file, "utf8"));
    return extractLandmarks(zones);
  } catch {
    return [];
  }
}
