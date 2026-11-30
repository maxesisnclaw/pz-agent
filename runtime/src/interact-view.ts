/**
 * What the thinking layer is shown of the game's own menus and recipes: short, flat and free of interface housekeeping.
 *
 * The bridge lists every entry of the right-click menu of one item or one square (with the entries that only manage the
 * interface already left out). Here the rest of the noise goes: walking to the spot, sitting on the ground, the
 * crafting-window shortcut (crafting has its own tool) and entries that wait for the mouse or the keyboard. What remains is
 * one line per thing the character can actually do, with the `path` and `fn` a plan's `interact` step takes verbatim.
 */

import type { CraftRecipeEntry, InteractClass, InteractOption } from "./bridge-types";

/** Entries that are always on offer and never what a plan means: moving to the spot, sitting down, putting into a box, the crafting window. */
const NOT_WORTH_LISTING = new Set(["onWalkTo", "onSitOnGround", "onPutItems", "OpenHandcraftWindow", "OpenBuildWindow", "onPlaceItemOnGround"]);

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
}

export interface OptionsView {
  options: ListedOption[];
  /** Entries left out because they need the mouse or the keyboard on the spot. */
  skippedInteractive: number;
  truncated: boolean;
}

const shortFn = (fn: string): string => fn.split(/[.:]/).at(-1) ?? fn;

/** The entries of a menu tree a plan can use, flattened, in menu order; the unavailable ones follow, few. */
export function listOptions(tree: InteractOption[]): OptionsView {
  const usable: ListedOption[] = [];
  const unavailable: ListedOption[] = [];
  let skippedInteractive = 0;
  const walk = (options: InteractOption[], trail: string[]): void => {
    for (const option of options) {
      if (option.fn === null || option.class === "group") {
        walk(option.children, option.label ? [...trail, option.label] : trail);
        continue;
      }
      if (option.class === "needs_cursor" || option.class === "needs_input") {
        if (!NOT_WORTH_LISTING.has(shortFn(option.fn))) skippedInteractive += 1;
        continue;
      }
      if (NOT_WORTH_LISTING.has(shortFn(option.fn))) continue;
      const entry: ListedOption = {
        path: option.path,
        label: [...trail, option.label].join(" > "),
        fn: option.fn,
        available: option.available,
        ...(option.class === "panel" || option.class === "destructive" ? { kind: option.class } : {}),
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
