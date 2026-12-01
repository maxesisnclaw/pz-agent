import type { EquippedWeapon } from "../src/bridge-types";
import { ReflexRuntime } from "../src/reflex-script/runtime";
import { ReflexStore } from "../src/reflex-script/store";
import type { FakeBridge } from "./fake-bridge";

/** A script with nothing to say: the 4 Hz layer stays out of the way (tests of the plan executor's own mapping of the cerebellum's events). */
export const SILENT_SCRIPT = "function reflex(snap, mem) { return null; }\nfunction dmn(snap, mem) { return null; }\n";

/** An in-memory runtime whose live version is `code` (v1 on top of the factory v0). */
export function scriptedReflex(code: string): ReflexRuntime {
  const store = ReflexStore.open(null);
  store.commitEvolved(code, { summary: "test script", generation: null, gate: null });
  return new ReflexRuntime({ store });
}

export const silentReflex = (): ReflexRuntime => scriptedReflex(SILENT_SCRIPT);

/** A usable melee weapon in the hands: the factory script fights only when armed. */
export const CROWBAR_IN_HANDS: EquippedWeapon = { id: 900, name: "Crowbar", fullType: "Base.Crowbar", maxDamage: 1.1, maxRange: 1.3, condition: 9, conditionMax: 10, twoHanded: false, ranged: false };

export function arm(bridge: FakeBridge): void {
  bridge.player.equippedWeapon = { ...CROWBAR_IN_HANDS };
}
