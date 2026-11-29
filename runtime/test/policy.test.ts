import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeCurfew, DEFAULT_POLICY, hourInWindow, PolicyError, PolicyStore, describePolicyChange } from "../src/policy";
import { until } from "./harness";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "pz-policy-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("policy defaults", () => {
  test("ship the storage routes, treasure table and safety rules the brief asks for", () => {
    const routes = DEFAULT_POLICY.storageMap.routes.map((route) => route.id);
    expect(routes).toEqual(["perishable", "dry_food", "medical", "books", "gear"]);
    expect(DEFAULT_POLICY.storageMap.routes[0]!.containerTypes).toContain("fridge");
    expect(DEFAULT_POLICY.storageMap.fallback.containerTypes.length).toBeGreaterThan(0);
    expect(DEFAULT_POLICY.treasureFilter.map((entry) => entry.label)).toEqual(expect.arrayContaining(["大锤", "发电机操作杂志", "消防斧", "撬棍", "大背包", "缝合针", "车钥匙", "汽油桶"]));
    expect(DEFAULT_POLICY.hardSafety.banMicrowave).toBe(true);
    expect(DEFAULT_POLICY.hardSafety.stoveMustBeOff).toBe(true);
    expect(DEFAULT_POLICY.hardSafety.autoLogout.enabled).toBe(true);
  });
});

describe("hot update", () => {
  test("a patch merges onto the live policy, bumps the version and notifies listeners at once", () => {
    const store = new PolicyStore(null);
    const seen: string[][] = [];
    store.onChange((change) => seen.push(change.changedKeys));
    const change = store.update({ safehouse: { name: "家", x: 10, y: 20, z: 0 }, scavengeRadius: 15, storageMap: { dryFoodPattern: "Canned" } });
    expect(change.next.version).toBe(DEFAULT_POLICY.version + 1);
    expect(store.get().safehouse).toEqual({ name: "家", x: 10, y: 20, z: 0, radius: 8 });
    expect(store.get().scavengeRadius).toBe(15);
    // nested objects merge: the rest of storageMap is untouched
    expect(store.get().storageMap.dryFoodPattern).toBe("Canned");
    expect(store.get().storageMap.routes.length).toBe(5);
    expect(seen).toEqual([["safehouse", "scavengeRadius", "storageMap"]]);
    expect(describePolicyChange(change)).toContain("safehouse");
  });

  test("arrays are replaced, a legacy curfew array becomes the curfew setting, and safehouse can be cleared with null", () => {
    const store = new PolicyStore(null);
    store.update({ safehouse: { name: "家", x: 1, y: 1, z: 0 }, curfew: [{ startHour: 22, endHour: 5, action: "shelter" }] });
    expect(store.get().curfew).toEqual({ enabled: true, startHour: 22, endHour: 5 });
    store.update({ safehouse: null });
    expect(store.get().safehouse).toBeNull();
  });

  test("an invalid patch is rejected as a whole and the live policy is unchanged", () => {
    const store = new PolicyStore(null);
    const before = JSON.stringify(store.get());
    expect(() => store.update({ scavengeRadius: -5, wishlist: [{ id: "x", match: "a", maxCount: 1, mode: "grab" }] })).toThrow(PolicyError);
    expect(JSON.stringify(store.get())).toBe(before);
  });

  test("changes are persisted to policy.json and survive a restart", () => {
    const file = join(tempDir(), "policy.json");
    const store = new PolicyStore(file);
    store.update({ minZombieClearance: 11, wishlist: [{ id: "bandage", match: "Bandage", maxCount: 3, mode: "auto_grab" }] });
    expect(JSON.parse(readFileSync(file, "utf8")).minZombieClearance).toBe(11);
    const reloaded = new PolicyStore(file);
    expect(reloaded.get().minZombieClearance).toBe(11);
    expect(reloaded.get().wishlist[0]!.id).toBe("bandage");
    store.close();
  });

  test("hand edits of policy.json are picked up by the file watcher without a restart", async () => {
    const file = join(tempDir(), "policy.json");
    const store = new PolicyStore(file);
    const sources: string[] = [];
    store.onChange((change) => sources.push(change.source));
    store.watchFile();
    const edited = { ...store.get(), scavengeRadius: 42 };
    writeFileSync(file, JSON.stringify(edited), "utf8");
    await until(() => store.get().scavengeRadius === 42, 3_000, "watcher reload");
    expect(sources).toContain("file");
    store.close();
  });

  test("an invalid hand edit is ignored and reported", async () => {
    const file = join(tempDir(), "policy.json");
    const store = new PolicyStore(file);
    const errors: string[] = [];
    store.watchFile((error) => errors.push(error.message));
    writeFileSync(file, JSON.stringify({ ...store.get(), scavengeRadius: "far" }), "utf8");
    await until(() => errors.length > 0, 3_000, "validation error");
    expect(store.get().scavengeRadius).toBe(DEFAULT_POLICY.scavengeRadius);
    store.close();
  });
});

describe("curfew windows", () => {
  test("a window that wraps midnight covers evening and early morning only", () => {
    const night = { startHour: 20, endHour: 6 };
    expect([20, 23.5, 0, 5.99].every((hour) => hourInWindow(hour, night))).toBe(true);
    expect([6, 12, 19.99].some((hour) => hourInWindow(hour, night))).toBe(false);
  });

  test("a daytime window and the active-window lookup", () => {
    const store = new PolicyStore(null);
    store.update({ curfew: [{ startHour: 12, endHour: 14, action: "shelter" }] });
    expect(activeCurfew(store.get(), 13)).not.toBeNull();
    expect(activeCurfew(store.get(), 15)).toBeNull();
  });
});
