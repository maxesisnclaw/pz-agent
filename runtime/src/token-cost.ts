import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Spend for the last 24 hours, from one JSON line per LLM call.
 *
 * The prices and the exchange rate are configuration, not folklore: they are the numbers the endpoint bills this model
 * at (USD per million tokens, `PZ_PRICE_*`) and the rate the owner reads the figure in (`PZ_CURRENCY_RATE`,
 * `PZ_CURRENCY_SYMBOL`). Unpriced configurations simply show 0.00.
 */

export interface TokenPrice {
  /** USD per 1M input tokens. */
  inputPerM: number;
  /** USD per 1M output tokens. */
  outputPerM: number;
  /** USD per 1M cached-read tokens. */
  cacheReadPerM: number;
  /** USD per 1M cache-write tokens. */
  cacheWritePerM: number;
}

/** Prices are USD per million tokens; zero until `PZ_PRICE_*` says otherwise. */
export const DEFAULT_TOKEN_PRICE: TokenPrice = { inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 };

/** Display currency: `local = usd * rate`, printed with `symbol`. */
export const DEFAULT_CURRENCY_RATE = 1;
export const DEFAULT_CURRENCY_SYMBOL = "$";

export const COST_WINDOW_MS = 24 * 60 * 60_000;

export interface UsageRecord {
  /** Epoch milliseconds. */
  at: number;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface CostWindow {
  /** Calls recorded inside the window. */
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The same four figures in millions, 2 decimals. */
  inputM: number;
  outputM: number;
  cacheReadM: number;
  cacheWriteM: number;
  /** What those tokens cost, USD and in the display currency, 2 decimals. */
  usd: number;
  local: number;
  /** Prefix of `local` (`¥`, `$`). */
  symbol: string;
  /** `12.34M 输入 / 0.56M 输出 · ¥1.23`, the one line the console shows. */
  text: string;
  /** ISO time of the oldest and newest call counted. */
  from: string | null;
  to: string | null;
}

export interface TokenCostOptions {
  /** JSON-lines file; null keeps the ledger in memory (tests). */
  file?: string | null;
  price?: TokenPrice;
  /** Display currency per USD and its symbol. */
  currencyRate?: number;
  currencySymbol?: string;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;
const millions = (tokens: number): number => round2(tokens / 1_000_000);

export class TokenCostLedger {
  private readonly file: string | null;
  private readonly price: TokenPrice;
  private readonly currencyRate: number;
  private readonly currencySymbol: string;
  private records: UsageRecord[] = [];

  constructor(options: TokenCostOptions = {}) {
    this.file = options.file ?? null;
    this.price = options.price ?? DEFAULT_TOKEN_PRICE;
    this.currencyRate = options.currencyRate ?? DEFAULT_CURRENCY_RATE;
    this.currencySymbol = options.currencySymbol ?? DEFAULT_CURRENCY_SYMBOL;
    if (this.file && existsSync(this.file)) this.records = readRecords(this.file);
  }

  /** One LLM call. Appends a line to the ledger file and keeps it for the rolling window. */
  record(model: string, usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }, at = Date.now()): UsageRecord {
    const record: UsageRecord = {
      at,
      model,
      input: usage.input ?? 0,
      output: usage.output ?? 0,
      cacheRead: usage.cacheRead ?? 0,
      cacheWrite: usage.cacheWrite ?? 0,
    };
    this.records.push(record);
    if (this.records.length > 20_000) this.records = this.records.filter((entry) => entry.at > at - 2 * COST_WINDOW_MS);
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true });
      appendFileSync(this.file, `${JSON.stringify(record)}\n`, "utf8");
    }
    return record;
  }

  /** Everything recorded in `(now - 24h, now]`. */
  window24h(now = Date.now()): CostWindow {
    const from = now - COST_WINDOW_MS;
    const counted = this.records.filter((entry) => entry.at > from && entry.at <= now);
    const sum = counted.reduce(
      (total, entry) => ({
        input: total.input + entry.input,
        output: total.output + entry.output,
        cacheRead: total.cacheRead + entry.cacheRead,
        cacheWrite: total.cacheWrite + entry.cacheWrite,
      }),
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    );
    const usd = round2(
      (sum.input / 1_000_000) * this.price.inputPerM +
        (sum.output / 1_000_000) * this.price.outputPerM +
        (sum.cacheRead / 1_000_000) * this.price.cacheReadPerM +
        (sum.cacheWrite / 1_000_000) * this.price.cacheWritePerM,
    );
    const local = round2(usd * this.currencyRate);
    const inputM = millions(sum.input);
    const outputM = millions(sum.output);
    return {
      calls: counted.length,
      ...sum,
      inputM,
      outputM,
      cacheReadM: millions(sum.cacheRead),
      cacheWriteM: millions(sum.cacheWrite),
      usd,
      local,
      symbol: this.currencySymbol,
      text: `${inputM.toFixed(2)}M 输入 / ${outputM.toFixed(2)}M 输出 · ${this.currencySymbol}${local.toFixed(2)}`,
      from: counted.length > 0 ? new Date(Math.min(...counted.map((entry) => entry.at))).toISOString() : null,
      to: counted.length > 0 ? new Date(Math.max(...counted.map((entry) => entry.at))).toISOString() : null,
    };
  }

  /** What the ledger knows, for tests and the log line at startup. */
  get size(): number {
    return this.records.length;
  }
}

function readRecords(file: string): UsageRecord[] {
  const records: UsageRecord[] = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Partial<UsageRecord>;
      if (typeof parsed.at !== "number" || typeof parsed.model !== "string") continue;
      records.push({
        at: parsed.at,
        model: parsed.model,
        input: Number(parsed.input ?? 0),
        output: Number(parsed.output ?? 0),
        cacheRead: Number(parsed.cacheRead ?? 0),
        cacheWrite: Number(parsed.cacheWrite ?? 0),
      });
    } catch {
      // a half-written last line after a crash is not a reason to lose the whole window
    }
  }
  return records;
}
