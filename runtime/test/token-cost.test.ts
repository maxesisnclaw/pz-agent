import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CURRENCY_RATE, DEFAULT_CURRENCY_SYMBOL, DEFAULT_TOKEN_PRICE, TokenCostLedger } from "../src/token-cost";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-28T12:00:00Z");

const tempFile = (): { dir: string; file: string } => {
  const dir = mkdtempSync(join(tmpdir(), "pz-cost-"));
  return { dir, file: join(dir, "token-usage.jsonl") };
};

describe("24 h model spend ledger", () => {
  test("only the last 24 hours count, and the four token kinds are summed separately", () => {
    const ledger = new TokenCostLedger();
    ledger.record("m", { input: 1_000_000, output: 100_000, cacheRead: 2_000_000, cacheWrite: 0 }, NOW - 23 * HOUR);
    ledger.record("m", { input: 500_000, output: 50_000, cacheRead: 0, cacheWrite: 10_000 }, NOW - 2 * HOUR);
    // outside the window on both sides: 25 h ago and one second in the future
    ledger.record("m", { input: 9_000_000, output: 9_000_000 }, NOW - 25 * HOUR);
    ledger.record("m", { input: 9_000_000 }, NOW + 1_000);

    const window = ledger.window24h(NOW);
    expect(window.calls).toBe(2);
    expect(window.input).toBe(1_500_000);
    expect(window.output).toBe(150_000);
    expect(window.cacheRead).toBe(2_000_000);
    expect(window.cacheWrite).toBe(10_000);
    expect(window.from).toBe(new Date(NOW - 23 * HOUR).toISOString());
    expect(window.to).toBe(new Date(NOW - 2 * HOUR).toISOString());
  });

  test("millions are formatted to 2 decimals, and the price is the one given to the constructor", () => {
    // per 1M: $0.30 in, $1.20 out, $0.006 cache read; display currency = CNY at 7.2
    const ledger = new TokenCostLedger({ price: { inputPerM: 0.3, outputPerM: 1.2, cacheReadPerM: 0.006, cacheWritePerM: 0 }, currencyRate: 7.2, currencySymbol: "¥" });
    ledger.record("some-model", { input: 1_234_567, output: 0, cacheRead: 0, cacheWrite: 0 }, NOW);
    const window = ledger.window24h(NOW);
    expect(window.inputM).toBe(1.23);
    expect(window.outputM).toBe(0);
    // 1.234567 M * $0.30 = $0.37037 → $0.37 → ¥2.664 → ¥2.66
    expect(window.usd).toBe(0.37);
    expect(window.local).toBe(2.66);
    expect(window.symbol).toBe("¥");
    expect(window.text).toContain("¥2.66");
  });

  test("without configured prices the figure is zero, in the configured currency", () => {
    expect(DEFAULT_TOKEN_PRICE).toEqual({ inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 });
    expect(DEFAULT_CURRENCY_RATE).toBe(1);
    expect(DEFAULT_CURRENCY_SYMBOL).toBe("$");

    const ledger = new TokenCostLedger();
    ledger.record("m", { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 }, NOW);
    const window = ledger.window24h(NOW);
    expect(window.usd).toBe(0);
    expect(window.local).toBe(0);
    expect(window.text).toContain("$0.00");
  });

  test("a price and a rate given to the constructor replace the defaults", () => {
    const ledger = new TokenCostLedger({ price: { inputPerM: 1, outputPerM: 2, cacheReadPerM: 0, cacheWritePerM: 0 }, currencyRate: 10, currencySymbol: "¥" });
    ledger.record("m", { input: 2_000_000, output: 500_000 }, NOW);
    const window = ledger.window24h(NOW);
    expect(window.usd).toBe(3);
    expect(window.local).toBe(30);
    expect(window.inputM).toBe(2);
    expect(window.outputM).toBe(0.5);
  });

  test("the JSON-lines file is what a restart reads back (and a torn last line does not lose the window)", () => {
    const { dir, file } = tempFile();
    try {
      const first = new TokenCostLedger({ file });
      first.record("m", { input: 100_000, output: 1_000 }, NOW - HOUR);
      const lines = readFileSync(file, "utf8").trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ model: "m", input: 100_000, output: 1_000, cacheRead: 0, cacheWrite: 0 });

      // a crash mid-write leaves half a line behind
      appendFileSync(file, "{\"at\":17", "utf8");
      const second = new TokenCostLedger({ file });
      second.record("m", { input: 200_000 }, NOW);
      const window = second.window24h(NOW);
      expect(window.calls).toBe(2);
      expect(window.input).toBe(300_000);
      expect(second.window24h(NOW).inputM).toBe(0.3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
