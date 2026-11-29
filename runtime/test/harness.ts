import { EventQueue } from "../src/events";
import { L1Engine } from "../src/l1-engine";
import { PolicyStore } from "../src/policy";
import { FakeBridge, HOME } from "./fake-bridge";

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function until(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000, what = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(8);
  }
  throw new Error(`timed out waiting for ${what}`);
}

export interface Rig {
  bridge: FakeBridge;
  policy: PolicyStore;
  events: EventQueue;
  engine: L1Engine;
}

/**
 * Engine wired to the fake bridge with a safehouse at HOME; ticks are driven by hand unless `run` is called.
 * The first-days TV schedule is off unless asked for (the fake clock starts at noon of an early day, which is a TV slot).
 */
export function makeRig(options: { safehouse?: boolean; policyPatch?: Record<string, unknown>; playerOverrides?: ConstructorParameters<typeof FakeBridge>[0]; tv?: boolean } = {}): Rig {
  const bridge = new FakeBridge(options.playerOverrides);
  const policy = new PolicyStore(null);
  if (options.safehouse !== false) policy.update({ safehouse: { name: "测试屋", ...HOME, radius: 6 }, curfew: [{ startHour: 20, endHour: 6, action: "shelter" }], minZombieClearance: 8, scavengeRadius: 30 });
  policy.update({ tvSchedule: { enabled: options.tv === true } });
  if (options.policyPatch) policy.update(options.policyPatch);
  const events = new EventQueue();
  const engine = new L1Engine({ bridge, policy, events, options: { tickMs: 10, skillPollMs: 6, chatPollMs: 0, ambientScanMs: 0 } });
  return { bridge, policy, events, engine };
}
