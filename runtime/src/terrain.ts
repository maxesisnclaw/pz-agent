/**
 * Pure readers of the bridge's semantic space reports (`/topology`, `/sectors`, `/fences`): what the thinking layer is told
 * about where it stands and the executor's choices that need the same facts (which compass direction is open for a drift,
 * which fence a lure goes to, which side of it to stand on). No I/O here.
 */

import type { Compass, FenceEntry, FencesReply, SectorEntry, SectorsReply, TopologyBuilding, TopologyOpening, TopologyReply, TopologyRoom } from "./bridge-types";
import { DIRECTION_WORDS } from "./plan-dag";

export const compassWordOf = (dir: string): string => DIRECTION_WORDS[dir as Compass] ?? dir;

const meters = (tiles: number): string => `${Math.round(tiles)} 米`;

/** What stops a sector, in the words a player would use. */
const BLOCKED_WORDS: Record<string, string> = {
  wall: "墙",
  solid: "实心障碍",
  door_locked: "锁死的门",
  door_blocked: "封死的门",
  window: "窗",
  low_fence: "矮护栏",
  unloaded: "没加载的地方",
  range: "",
  none: "",
};

export const blockedWord = (blockedBy: string): string => BLOCKED_WORDS[blockedBy] ?? blockedBy;

// ---- sectors --------------------------------------------------------------------------------------------------------

/** How good a heading is for walking away or drifting: far clear distance, no zombies in the 45° wedge, nothing hard in the way. */
export function sectorScore(sector: SectorEntry): number {
  const open = Math.min(sector.clearDist, 14);
  const zombiePenalty = sector.zombies * 6 + (sector.nearestZombie !== null && sector.nearestZombie < 6 ? 6 : 0);
  const hardStop = sector.clearDist < 3 && sector.blockedBy !== "range" && sector.blockedBy !== "none" ? 4 : 0;
  return open - zombiePenalty - hardStop;
}

/** The best compass direction to head (or null when every wedge is shut within a couple of tiles). */
export function pickOpenDirection(reply: SectorsReply | null | undefined, options: { avoid?: readonly string[]; minClear?: number } = {}): Compass | null {
  if (!reply) return null;
  const avoid = new Set(options.avoid ?? []);
  const minClear = options.minClear ?? 3;
  let best: { dir: Compass; score: number } | null = null;
  for (const sector of reply.sectors) {
    if (avoid.has(sector.dir) || sector.clearDist < minClear) continue;
    const score = sectorScore(sector);
    if (!best || score > best.score) best = { dir: sector.dir, score };
  }
  return best?.dir ?? null;
}

/** The wedge facing most of the nearby zombies' weight, used to prefer the opposite side. */
export function zombieSideDirs(reply: SectorsReply | null | undefined): Compass[] {
  return (reply?.sectors ?? []).filter((sector) => sector.zombies > 0).map((sector) => sector.dir);
}

/**
 * One or two lines: the open directions best first, where the zombies are, and the wedges that end in a wall or a low fence
 * right next to the character (so a `head` or a `peel_retreat` does not point at them).
 */
export function sectorLines(reply: SectorsReply | null | undefined): string[] {
  if (!reply || reply.sectors.length === 0) return [];
  const ordered = [...reply.sectors].sort((a, b) => sectorScore(b) - sectorScore(a));
  const open = ordered.filter((sector) => sector.clearDist >= 5 && sector.zombies === 0).slice(0, 4);
  const withZombies = reply.sectors.filter((sector) => sector.zombies > 0);
  const tight = reply.sectors.filter((sector) => sector.clearDist <= 2 && blockedWord(sector.blockedBy) !== "");
  const lines: string[] = [];
  lines.push(`八方向通畅：${open.length > 0 ? open.map((sector) => `${compassWordOf(sector.dir)} ${meters(sector.clearDist)}${sector.clearDist >= reply.range ? "+" : ""}${sector.blockedBy === "low_fence" ? "（尽头矮护栏）" : ""}`).join("、") : "没有五米以上又没怪的方向"}（head / peel_retreat 的 direction 用 N/NE/E/SE/S/SW/W/NW）`);
  const extras: string[] = [];
  if (withZombies.length > 0) extras.push(`有僵尸：${withZombies.map((sector) => `${compassWordOf(sector.dir)} ${sector.zombies} 只${sector.nearestZombie !== null ? `（最近 ${meters(sector.nearestZombie)}）` : ""}`).join("、")}`);
  if (tight.length > 0) extras.push(`紧邻阻挡：${tight.map((sector) => `${compassWordOf(sector.dir)} ${sector.clearDist} 格就是${blockedWord(sector.blockedBy)}`).join("、")}`);
  if (extras.length > 0) lines.push(`  ${extras.join("；")}`);
  return lines;
}

// ---- fences ---------------------------------------------------------------------------------------------------------

export interface FenceAnchor {
  x: number;
  y: number;
  side: "N" | "W";
  kind: "fence" | "window";
  distance: number;
  bearing: string;
  /** The side to stand on (`S1` south / east, `S2` north / west, `auto`): away from where most zombies are. */
  stand: "S1" | "S2" | "auto";
  standWord: string;
  zombiesS1: number;
  zombiesS2: number;
}

/** Fences and climbable windows as lure anchors, nearest first. Fences the character cannot stand next to are dropped. */
export function fenceAnchors(reply: FencesReply | null | undefined, limit = 6): FenceAnchor[] {
  if (!reply) return [];
  return reply.fences
    .filter((fence) => fence.S1.standable || fence.S2.standable)
    .slice(0, limit)
    .map((fence) => anchorOf(fence));
}

function anchorOf(fence: FenceEntry): FenceAnchor {
  const names = fence.sideNames ?? (fence.side === "N" ? { S1: "south", S2: "north" } : { S1: "east", S2: "west" });
  const word = (side: "S1" | "S2" | "auto"): string => {
    if (side === "auto") return "按现场自动选的一侧";
    const text = names[side];
    return { south: "南侧", north: "北侧", east: "东侧", west: "西侧" }[text] ?? text;
  };
  const stand = fence.suggestedStand;
  return { x: fence.x, y: fence.y, side: fence.side, kind: fence.kind, distance: fence.distance, bearing: fence.bearing, stand, standWord: word(stand), zombiesS1: fence.zombiesS1, zombiesS2: fence.zombiesS2 };
}

/** `战术地形（combat 的 lure_to_fence 自动借最近的可用护栏，不用写坐标）：矮护栏，东北 6 米，怪在南侧→站北侧` (no coordinates: the plan never copies them). */
export function fenceLine(anchors: FenceAnchor[], limit = 3): string | null {
  if (anchors.length === 0) return null;
  const parts = anchors.slice(0, limit).map((anchor) => {
    const kind = anchor.kind === "window" ? "可翻窗" : "矮护栏";
    const crowd = anchor.zombiesS1 + anchor.zombiesS2 > 0 ? `，怪在${anchor.zombiesS1 > anchor.zombiesS2 ? (anchor.side === "N" ? "南" : "东") : anchor.side === "N" ? "北" : "西"}侧→站${anchor.standWord}` : "，附近没怪";
    return `${kind}，${compassWordOf(anchor.bearing)} ${meters(anchor.distance)}${crowd}`;
  });
  return `战术地形（combat 的 lure_to_fence 自动借最近的可用护栏，不用写坐标）：${parts.join("；")}`;
}

/**
 * The fence entry the plan named (within a tile), else the usable fence nearest to the named spot (the character has walked on since
 * the picture was read, or the line is a long one); without a named spot the one nearest the character. Null when there is none.
 */
export function chooseFence(reply: FencesReply | null | undefined, wanted?: { x: number; y: number }): FenceEntry | null {
  const fences = (reply?.fences ?? []).filter((fence) => fence.S1.standable || fence.S2.standable);
  if (fences.length === 0) return null;
  if (wanted) {
    const exact = fences.find((fence) => Math.abs(fence.x - wanted.x) <= 1 && Math.abs(fence.y - wanted.y) <= 1);
    if (exact) return exact;
    let best = fences[0]!;
    let bestDistance = Math.hypot(best.x - wanted.x, best.y - wanted.y);
    for (const fence of fences) {
      const distance = Math.hypot(fence.x - wanted.x, fence.y - wanted.y);
      if (distance < bestDistance) {
        best = fence;
        bestDistance = distance;
      }
    }
    return best;
  }
  return fences[0]!;
}

// ---- topology -------------------------------------------------------------------------------------------------------

const ROOM_WORDS: Record<string, string> = {
  kitchen: "厨房",
  bedroom: "卧室",
  livingroom: "客厅",
  bathroom: "浴室",
  hall: "过道",
  garage: "车库",
  basement: "地下室",
  storageunit: "储物间",
  laundry: "洗衣房",
  diningroom: "餐厅",
  closet: "衣帽间",
  office: "办公室",
  shed: "棚屋",
  outside: "室外",
};

/** A floor in the words a player uses: z 0 is the ground floor (1楼), z -1 the first basement level. */
export const floorLabel = (z: number): string => (z >= 0 ? `${Math.round(z) + 1}楼` : `地下${Math.round(-z)}层`);

/** The game's own room name with a Chinese gloss when we know one: `kitchen（厨房）`. The English one is what `go_room` takes. */
export const roomText = (name: string | null | undefined): string => {
  if (!name) return "室内";
  const gloss = ROOM_WORDS[name.toLowerCase()];
  return gloss ? `${name}（${gloss}）` : name;
};

/** Doors and windows that lead in or out of the building the character stands in (one side outside, or into another building). */
function exitsOf(topology: TopologyReply): TopologyOpening[] {
  const own = topology.origin.buildingDefId;
  return topology.openings.filter((opening) => {
    if (opening.kind !== "door" && opening.kind !== "window") return false;
    const from = opening.from;
    const to = opening.to;
    if (!from || !to) return false;
    return from.outside !== to.outside || (own !== null && (from.roomDefId === null) !== (to.roomDefId === null));
  });
}

const openingState = (opening: TopologyOpening): string => {
  const state = opening.state;
  if (opening.kind === "window") {
    if (state.barricaded) return "钉了木板";
    if (state.locked) return "锁着";
    return state.open ? "开着，能翻" : "关着，能翻（先开再翻）";
  }
  if (state.barricaded || state.obstructed) return "封死";
  if (state.locked) return "锁死";
  return state.open ? "开着" : "关着，能推开";
};

/**
 * `本栋：…` — where the character stands (building, room), the rooms that can be walked to from here through open edges and
 * unlocked doors (nearest first, with the zombies in them) and the way out. Empty when the topology says the character is outside.
 */
export function topologyLines(topology: TopologyReply | null | undefined): string[] {
  if (!topology) return [];
  const origin = topology.origin;
  const lines: string[] = [];
  if (!origin.inside) {
    const exits = topology.openings.filter((opening) => opening.kind === "door" || opening.kind === "window").slice(0, 3);
    lines.push(`位置拓扑：在室外（${origin.x},${origin.y}）${exits.length > 0 ? `；身边的门窗：${exits.map((opening) => `${opening.kind === "window" ? "窗" : "门"}(${opening.x},${opening.y})${openingState(opening)}`).join("、")}` : ""}`);
    return lines;
  }
  const mine = topology.reachableRooms.filter((room) => room.buildingDefId === origin.buildingDefId && room.name !== "outside").sort((a, b) => a.dist - b.dist);
  const floorOf = (room: TopologyRoom): number => room.z ?? room.floor;
  const floors = new Set(mine.map(floorOf));
  if (floors.size <= 1) {
    const rooms = mine.slice(0, 7).map((room) => `${roomText(room.name)}${room.dist > 0 ? ` ${room.dist} 步` : "（脚下）"}${room.zombies > 0 ? `，里面 ${room.zombies} 只怪` : ""}`);
    lines.push(`位置拓扑：在 ${roomText(origin.room)}${origin.buildingDefId ? `，本栋编号 ${origin.buildingDefId}` : ""}；可走到的房间（含经未锁门）：${rooms.length > 0 ? rooms.join("、") : "只有脚下这间"}`);
  } else {
    // a building of several floors: every room carries its floor, the ones on another floor say they are reached by the stairs
    // (go_room takes the room name and walks the stairs itself)
    const here = mine.filter((room) => floorOf(room) === origin.z).slice(0, 6);
    const elsewhere = mine.filter((room) => floorOf(room) !== origin.z).sort((a, b) => floorOf(a) - floorOf(b) || a.dist - b.dist).slice(0, 8);
    const rooms = [...here, ...elsewhere].map((room) => {
      const where = floorOf(room) === origin.z ? floorLabel(floorOf(room)) : `${floorLabel(floorOf(room))}，走楼梯`;
      return `${roomText(room.name)}(${where})${room.dist > 0 ? ` ${room.dist} 步` : "（脚下）"}${room.zombies > 0 ? `，里面 ${room.zombies} 只怪` : ""}`;
    });
    lines.push(`位置拓扑：在 ${roomText(origin.room)}（${floorLabel(origin.z)}）${origin.buildingDefId ? `，本栋编号 ${origin.buildingDefId}` : ""}；本栋可达房间：${rooms.join("、")}`);
    const stairs = (topology.stairs ?? []).slice(0, 3).map((stair) => `(${stair.foot.x},${stair.foot.y}) ${floorLabel(stair.foot.z)}${stair.lowerRoom ? ` ${roomText(stair.lowerRoom)}` : ""}↔${floorLabel(stair.landing.z)}${stair.upperRoom ? ` ${roomText(stair.upperRoom)}` : ""}`);
    if (stairs.length > 0) lines.push(`  楼梯：${stairs.join("、")}（go_room / approach / move_to 的目标在别的楼层时，小脑自己走楼梯，不用拆成上楼、下楼两步）`);
  }
  const exits = exitsOf(topology)
    .map((opening) => ({ opening, distance: Math.hypot(opening.x - origin.x, opening.y - origin.y) }))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 4);
  const blocked = topology.openings.filter((opening) => opening.kind === "door" && (opening.state.locked || opening.state.barricaded || opening.state.obstructed)).length;
  if (exits.length > 0 || blocked > 0) {
    const text = exits.map(({ opening, distance }) => `${opening.kind === "window" ? "窗" : "门"}(${opening.x},${opening.y}，${meters(distance)})${openingState(opening)}`);
    lines.push(`  出口：${text.length > 0 ? text.join("、") : "附近没有出口"}${blocked > 0 ? `；另有 ${blocked} 扇门锁死或封死` : ""}`);
  }
  return lines;
}

/** A building's entrances as the plan can use them: how many unlocked doors (and open walls) can really be reached, and how many windows can be climbed. */
export function reachableEntrances(building: TopologyBuilding): { doors: number; windows: number; beyondScan: number; locked: number } {
  return { doors: building.usableEntrances, windows: building.climbableWindows, beyondScan: building.usableEntrancesBeyondScan, locked: building.lockedOrBlockedDoors };
}
