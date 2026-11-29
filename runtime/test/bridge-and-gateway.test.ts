import { describe, expect, test } from "bun:test";
import { BridgeClient, BridgeError } from "../src/bridge-client";
import { loadConfig } from "../src/config";
import { llmHeaders } from "../src/llm";

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("BridgeClient", () => {
  test("GET/POST go to the documented paths with JSON bodies", async () => {
    const seen: Array<{ url: string; method: string; body?: string }> = [];
    const client = new BridgeClient({
      baseUrl: "http://bridge/",
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen.push({ url, method: init.method!, body: init.body as string | undefined });
        return reply(200, { ok: true });
      }) as unknown as typeof fetch,
    });
    await client.state();
    await client.containers(99);
    await client.doors(0);
    await client.chatRecent(12);
    await client.walkTo({ x: 1, y: 2, minZombieClearance: 4 });
    await client.transferItem({ itemId: 5, from: "inventory", to: "obj:1,2,0:0:0" });
    await client.doorToggle({ objectKey: "door:1,1,0:0", op: "close" });
    await client.chat("all", "测试");
    expect(seen.map((entry) => `${entry.method} ${entry.url}`)).toEqual([
      "GET http://bridge/state",
      "GET http://bridge/containers?radius=24", // clamped to the bridge's 1..24 (M2.5)
      "GET http://bridge/nearby/doors?radius=1",
      "GET http://bridge/chat/recent?since=12",
      "POST http://bridge/action/walk_to",
      "POST http://bridge/action/transfer_item",
      "POST http://bridge/action/door_toggle",
      "POST http://bridge/chat",
    ]);
    expect(JSON.parse(seen[4]!.body!)).toEqual({ x: 1, y: 2, minZombieClearance: 4 });
    expect(JSON.parse(seen[7]!.body!).text).toBe("测试");
  });

  test("bridge 0.5.1: wear_item, walk_to's arrivalRadius and a stomp attack go to the documented paths", async () => {
    const seen: Array<{ url: string; method: string; body?: string }> = [];
    const client = new BridgeClient({
      baseUrl: "http://bridge/",
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen.push({ url, method: init.method!, body: init.body as string | undefined });
        return reply(200, { ok: true });
      }) as unknown as typeof fetch,
    });
    await client.wearItem(4321);
    await client.walkTo({ x: 3, y: 4, minZombieClearance: 0, arrivalRadius: 0.4 });
    await client.attack({ targetId: 9, mode: "stomp" });
    expect(seen.map((entry) => `${entry.method} ${entry.url}`)).toEqual([
      "POST http://bridge/action/wear_item",
      "POST http://bridge/action/walk_to",
      "POST http://bridge/action/attack",
    ]);
    expect(JSON.parse(seen[0]!.body!)).toEqual({ itemId: 4321 });
    expect(JSON.parse(seen[1]!.body!)).toEqual({ x: 3, y: 4, minZombieClearance: 0, arrivalRadius: 0.4 });
    expect(JSON.parse(seen[2]!.body!)).toEqual({ targetId: 9, mode: "stomp" });
  });

  test("bridge error replies become structured BridgeErrors carrying code, status and detail", async () => {
    const client = new BridgeClient({ fetchImpl: (async () => reply(409, { ok: false, error: "no_room", message: "container full", free: 0.5 })) as unknown as typeof fetch });
    const error = (await client.transferItem({ itemId: 1, from: "a", to: "b" }).catch((caught) => caught)) as BridgeError;
    expect(error).toBeInstanceOf(BridgeError);
    expect(error).toMatchObject({ kind: "http", status: 409, code: "no_room", detail: { free: 0.5 } });
    const gone = new BridgeClient({ fetchImpl: (async () => reply(409, { ok: false, error: "not_in_game" })) as unknown as typeof fetch });
    expect(((await gone.state().catch((caught) => caught)) as BridgeError).notInGame).toBe(true);
  });

  test("timeouts, refused connections and garbage replies are told apart", async () => {
    const slow = new BridgeClient({ timeoutMs: 30, fetchImpl: ((_url: string, init: RequestInit) => new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }))))) as unknown as typeof fetch });
    expect(((await slow.health().catch((caught) => caught)) as BridgeError).kind).toBe("timeout");
    const down = new BridgeClient({ fetchImpl: (async () => Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof fetch });
    expect(((await down.health().catch((caught) => caught)) as BridgeError).kind).toBe("network");
    const garbage = new BridgeClient({ fetchImpl: (async () => new Response("<html>", { status: 502 })) as unknown as typeof fetch });
    expect(((await garbage.health().catch((caught) => caught)) as BridgeError).kind).toBe("protocol");
  });

  test("M2.5 endpoints: container flags, buildings, tvs, climb_window and tv go to the documented paths", async () => {
    const seen: Array<{ url: string; method: string; body?: string }> = [];
    const client = new BridgeClient({
      baseUrl: "http://bridge",
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen.push({ url, method: init.method!, body: init.body as string | undefined });
        return reply(200, { ok: true });
      }) as unknown as typeof fetch,
    });
    await client.containers(20, { includeFloor: true, includeVehicles: true });
    await client.containers(6, { includeFloor: true });
    await client.buildings(500);
    await client.tvs(12);
    await client.climbWindow("window:1,2,0:3");
    await client.tv({ objectKey: "tv:1,2,0:4", power: true, volume: 0.15, channel: "Life and Living" });
    await client.walkTo({ x: 1, y: 2, ignoreWalledZombies: false });
    expect(seen.map((entry) => `${entry.method} ${entry.url}`)).toEqual([
      "GET http://bridge/containers?radius=20&includeFloor=true&includeVehicles=true",
      "GET http://bridge/containers?radius=6&includeFloor=true",
      "GET http://bridge/nearby/buildings?radius=120",
      "GET http://bridge/nearby/tvs?radius=12",
      "POST http://bridge/action/climb_window",
      "POST http://bridge/action/tv",
      "POST http://bridge/action/walk_to",
    ]);
    expect(JSON.parse(seen[4]!.body!)).toEqual({ objectKey: "window:1,2,0:3" });
    expect(JSON.parse(seen[5]!.body!)).toEqual({ objectKey: "tv:1,2,0:4", power: true, volume: 0.15, channel: "Life and Living" });
    expect(JSON.parse(seen[6]!.body!).ignoreWalledZombies).toBe(false);
  });
});

describe("LLM configuration", () => {
  // Blank optional keys = "unset": the defaults apply (Bun also loads runtime/.env into process.env, so an explicit
  // blank keeps this test independent of the machine it runs on).
  const base = {
    PZ_LLM_BASE_URL: "https://api.example.com/v1/",
    PZ_LLM_API_KEY: "test-key",
    PZ_LLM_MODEL: "some-model",
    PZ_CONTROL_TOKEN: "t",
    PZ_LLM_CONTEXT_WINDOW: "",
    PZ_LLM_MAX_OUTPUT_TOKENS: "",
    PZ_LLM_VISION: "",
    PZ_LLM_THINKING_FORMAT: "",
    PZ_LLM_REASONING_REPLAY: "",
    PZ_LLM_SESSION_HEADER: "",
    PZ_PRICE_INPUT_PER_M: "",
    PZ_PRICE_OUTPUT_PER_M: "",
    PZ_PRICE_CACHE_READ_PER_M: "",
    PZ_PRICE_CACHE_WRITE_PER_M: "",
    PZ_CURRENCY_RATE: "",
    PZ_CURRENCY_SYMBOL: "",
  };

  test("the endpoint, the key and the model come from the environment; limits default to a plain chat model", () => {
    const config = loadConfig(base, null);
    expect(config.llm).toEqual({
      baseUrl: "https://api.example.com/v1",
      apiKey: "test-key",
      model: "some-model",
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      vision: false,
      thinkingFormat: "deepseek",
      reasoningReplay: true,
      sessionHeader: "X-PZ-Session",
    });
    expect(llmHeaders(config.llm, "pz-agent-abc123")).toEqual({ "X-PZ-Session": "pz-agent-abc123" });
  });

  test("every optional value — limits, vision, thinking format, header, prices, currency — is configurable", () => {
    const config = loadConfig(
      {
        ...base,
        PZ_LLM_CONTEXT_WINDOW: "1000000",
        PZ_LLM_MAX_OUTPUT_TOKENS: "384000",
        PZ_LLM_VISION: "true",
        PZ_LLM_THINKING_FORMAT: "none",
        PZ_LLM_REASONING_REPLAY: "false",
        PZ_LLM_SESSION_HEADER: "X-Session-Id",
        PZ_PRICE_INPUT_PER_M: "0.3",
        PZ_PRICE_OUTPUT_PER_M: "1.2",
        PZ_PRICE_CACHE_READ_PER_M: "0.006",
        PZ_PRICE_CACHE_WRITE_PER_M: "0.05",
        PZ_CURRENCY_RATE: "7.2",
        PZ_CURRENCY_SYMBOL: "¥",
      },
      null,
    );
    expect(config.llm).toMatchObject({ contextWindow: 1_000_000, maxOutputTokens: 384_000, vision: true, thinkingFormat: "none", reasoningReplay: false, sessionHeader: "X-Session-Id" });
    expect(config.price).toEqual({ inputPerM: 0.3, outputPerM: 1.2, cacheReadPerM: 0.006, cacheWritePerM: 0.05 });
    expect(config.currencyRate).toBe(7.2);
    expect(config.currencySymbol).toBe("¥");
    expect(llmHeaders(config.llm, "s")).toEqual({ "X-Session-Id": "s" });
  });

  test("a missing base URL or model is an error that names the key", () => {
    expect(() => loadConfig({ ...base, PZ_LLM_BASE_URL: "" }, null)).toThrow("PZ_LLM_BASE_URL");
    expect(() => loadConfig({ ...base, PZ_LLM_MODEL: "" }, null)).toThrow("PZ_LLM_MODEL");
  });
});
