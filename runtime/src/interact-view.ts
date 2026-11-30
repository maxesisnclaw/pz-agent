/**
 * What the thinking layer is shown of the game's own menus and recipes: short, flat and free of interface housekeeping.
 *
 * The bridge lists every entry of the right-click menu of one item or one square (with the entries that only manage the
 * interface already left out). Here the rest of the noise goes: walking to the spot, sitting on the ground, the
 * crafting-window shortcut (crafting has its own tool) and entries that wait for the mouse or the keyboard. What remains is
 * one line per thing the character can actually do, with the `path` and `fn` a plan's `interact` step takes verbatim.
 */

import type { CraftRecipeEntry, InteractClass, InteractNeeds, InteractOption } from "./bridge-types";

/** Entries that are always on offer and never what a plan means: moving to the spot, sitting down, putting into a box, the crafting window. */
const NOT_WORTH_LISTING = new Set(["onWalkTo", "onSitOnGround", "onPutItems", "OpenHandcraftWindow", "OpenBuildWindow"]);
/** Entries that are never offered as a short `#number` (the thinking layer can still find them with `discover_interactions`): throwing things away, moving into boxes, the second hand. */
const NOT_A_SHORT_REF = new Set([
  "onDropItems",
  "onMoveItemsTo",
  "OnSecondWeapon",
  "attachItem",
  "removeAttach",
  "onPlaceItemOnGround",
  "onRenameBag",
  "onRenameMap",
  // the fluid windows wait for the mouse, and emptying a bottle pours it away
  "showInfo",
  "transferFluids",
  "emptyFluidContainer",
  "AutoDrinkOff",
  "AutoDrinkOn",
  "onSitOnGround",
  // looking at a garment only opens its window
  "onInspectClothing",
]);
/** Entries nobody wants offered in the picture even when the game lists them: interface housekeeping that slips past the bridge's own filter. */
const INTERFACE_LABEL = /收藏|取消收藏|不想要|不再想要|禁止制作|不要制作|提示|显示详情|查看详情/;

export const MAX_LISTED_OPTIONS = 14;
const MAX_LISTED_UNAVAILABLE = 4;
const MAX_REASON_CHARS = 80;

export interface ListedOption {
  path: number[];
  /** The game's own words for the entry, with the submenu it sits in in front (`窗户 > 关闭窗帘`). */
  label: string;
  fn: string;
  available: boolean;
  /** Why an unavailable entry is greyed out. */
  reason?: string;
  /** Only said when the entry is not a plain action: it opens a window (`panel`) or breaks something (`destructive`). */
  kind?: Extract<InteractClass, "panel" | "destructive">;
  /** The entry waits for something that has to be handed to it (bridge 0.6.1): `confirm` (sleep), `oven` (the stove dial, optional), `placeAt`, `inputText`. */
  needs?: InteractNeeds;
  /** The game's own word for the entry alone, without the submenu it sits in. */
  leaf?: string;
}

export interface OptionsView {
  options: ListedOption[];
  /** Entries left out because they need the mouse or the keyboard on the spot. */
  skippedInteractive: number;
  truncated: boolean;
}

export const shortFn = (fn: string): string => fn.split(/[.:]/).at(-1) ?? fn;

export interface ListOptions {
  /** Also list the entries that put an item on a chosen square / type a text (they need `placeAt` / `inputText`). */
  includeFed?: boolean;
}

/** The entries of a menu tree a plan can use, flattened, in menu order; the unavailable ones follow, few. */
export function listOptions(tree: InteractOption[], listing: ListOptions = {}): OptionsView {
  const usable: ListedOption[] = [];
  const unavailable: ListedOption[] = [];
  let skippedInteractive = 0;
  const walk = (options: InteractOption[], trail: string[]): void => {
    for (const option of options) {
      if (option.fn === null || option.class === "group") {
        walk(option.children, option.label ? [...trail, option.label] : trail);
        continue;
      }
      const needsFed = option.class === "needs_cursor" || option.class === "needs_input";
      // an entry the bridge can feed is a real action: the yes/no of the bed is always listed, a placement or a text only when asked for
      const feedable = option.needs === "confirm" || (listing.includeFed === true && (option.needs === "placeAt" || option.needs === "inputText"));
      if (needsFed && !feedable) {
        if (!NOT_WORTH_LISTING.has(shortFn(option.fn)) && shortFn(option.fn) !== "onPlaceItemOnGround" && !option.needs) skippedInteractive += 1;
        continue;
      }
      if (NOT_WORTH_LISTING.has(shortFn(option.fn))) continue;
      const entry: ListedOption = {
        path: option.path,
        label: [...trail, option.label].join(" > "),
        fn: option.fn,
        available: option.available,
        leaf: option.label,
        ...(option.class === "panel" || option.class === "destructive" ? { kind: option.class } : {}),
        ...(option.needs ? { needs: option.needs } : {}),
      };
      if (!option.available) {
        if (option.reason) entry.reason = option.reason.length > MAX_REASON_CHARS ? `${option.reason.slice(0, MAX_REASON_CHARS - 1)}…` : option.reason;
        unavailable.push(entry);
      } else usable.push(entry);
      walk(option.children, trail);
    }
  };
  walk(tree, []);
  const all = [...usable, ...unavailable.slice(0, MAX_LISTED_UNAVAILABLE)];
  return { options: all.slice(0, MAX_LISTED_OPTIONS), skippedInteractive, truncated: all.length > MAX_LISTED_OPTIONS };
}

export interface ListedRecipe {
  name: string;
  displayName: string;
  category: string;
  /** Rough length of the work in game ticks (what the bridge reports). */
  timeTicks: number;
  canPerform: boolean;
  needs: string;
  makes: string;
}

export function listRecipes(recipes: CraftRecipeEntry[]): ListedRecipe[] {
  return recipes.map((recipe) => ({
    name: recipe.name,
    displayName: recipe.displayName,
    category: recipe.category,
    timeTicks: recipe.timeTicks,
    canPerform: recipe.canPerform,
    needs: recipe.inputsSummary,
    makes: recipe.outputsSummary,
  }));
}

/**
 * The entries of a menu that become short `#number`s in the [现场]: what a plan presses by writing `{type:"interact", ref}`.
 * Left out: everything unavailable, anything that breaks something for real, interface housekeeping, throwing away and moving into
 * boxes, entries that need a typed text or a chosen square, the microwave (never used), and a second copy of the same word.
 */
export function shortRefOptions(tree: InteractOption[], item?: { weapon?: boolean; tool?: boolean; foodUnsafe?: boolean }): ListedOption[] {
  const view = listOptions(tree);
  const seen = new Set<string>();
  let eatOffered = false;
  const out: ListedOption[] = [];
  for (const entry of view.options) {
    if (!entry.available || entry.kind === "destructive") continue;
    const short = shortFn(entry.fn);
    if (NOT_A_SHORT_REF.has(short)) continue;
    // every carried thing can be held in the right hand; that is only worth a number for something that is used in the hand
    if (short === "OnPrimaryWeapon" && item && !item.weapon && !item.tool) continue;
    // the menu would let the character eat anything; the bridge's own /action/eat never did (raw meat, rotten, tainted, burnt, frozen): such food is not offered to be eaten
    if (/^onEat/.test(short)) {
      if (item?.foodUnsafe) continue;
      // "all / half / a quarter": one number is enough, the whole portion
      if (eatOffered) continue;
      eatOffered = true;
    }
    if (/microwave/i.test(entry.fn) || /Microwave/.test(short)) continue;
    if (entry.needs === "placeAt" || entry.needs === "inputText") continue;
    const word = entry.leaf ?? entry.label;
    if (INTERFACE_LABEL.test(word)) continue;
    const key = `${word}|${short}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}
/**
 * How an entry reads as a short `#number` line: the game's own submenu words without the object's name in front
 * (`白色立式水槽 > 灌满 > 塑料杯(空)` → `灌满·塑料杯(空)`, `吃 > 全部` → `吃·全部`, `白色立式水槽 > 饮用` → `饮用`).
 */
export function refLabel(label: string, targetKind: "item" | "world"): string {
  const parts = label.split(" > ").map((part) => part.trim()).filter((part) => part !== "");
  // a world menu opens with the object's own name as its header
  const words = targetKind === "world" && parts.length > 1 ? parts.slice(1) : parts;
  const out: string[] = [];
  for (const word of words) {
    const last = out.at(-1);
    // "灌满" then "灌满全部" says it once
    if (last !== undefined && word.startsWith(last)) out[out.length - 1] = word;
    else out.push(word);
  }
  return out.join("·") || label;
}