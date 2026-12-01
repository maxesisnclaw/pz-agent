/**
 * The sandbox the hot-swappable script runs in.
 *
 * - `node:vm` context over a null-prototype global, code generation from strings and wasm off, nothing host-side injected: the
 *   only things the script can touch are its own built-ins, a frozen read-only `Math` (no `random`) and the two values of the call.
 * - The snapshot goes in as a JSON string and is frozen inside; the answer and the `mem` bag come out as JSON, so no object of the
 *   host realm ever crosses the boundary and no reference to a script object survives a tick.
 * - A static scan refuses the words an escape needs (and the unbounded loops) before the source is even compiled; the 5 ms hard
 *   timeout and the outer try/catch cover everything the scan cannot see.
 * - `mem` is limited to 4 KB of pure JSON and wiped when a new generation (or a new version) starts.
 */

import vm from "node:vm";
import { validateAction, type ReflexAction, type ReflexSnapshot, type ScriptKind } from "./types";

export const TICK_TIMEOUT_MS = 5;
export const MAX_SOURCE_CHARS = 24_000;
export const MAX_MEM_CHARS = 4_096;
const MAX_OUTPUT_CHARS = 1_200;

/** Words the script may not even contain (checked after comments are stripped, strings kept). */
const FORBIDDEN = [
  "require",
  "import",
  "process",
  "eval",
  "Function",
  "globalThis",
  "global",
  "fetch",
  "Bun",
  "Deno",
  "Buffer",
  "Proxy",
  "Reflect",
  "constructor",
  "__proto__",
  "prototype",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "queueMicrotask",
  "Promise",
  "async",
  "await",
  "WebAssembly",
  "SharedArrayBuffer",
  "Atomics",
  "XMLHttpRequest",
  "WebSocket",
  "Date",
];
const FORBIDDEN_WORDS = new RegExp(`(?<![A-Za-z0-9_$])(?:${FORBIDDEN.join("|")})(?![A-Za-z0-9_$])`, "g");
const FORBIDDEN_PATTERNS: Array<{ re: RegExp; what: string }> = [
  { re: /Math\s*\.\s*random/, what: "Math.random" },
  { re: /while\s*\(\s*(?:true|1|!0|!!1)\s*\)/, what: "while (true)" },
  { re: /for\s*\(\s*;\s*;\s*\)/, what: "for (;;)" },
  { re: /do\s*\{[\s\S]*?\}\s*while\s*\(\s*(?:true|1)\s*\)/, what: "do { } while (true)" },
];

/** Drops `//` and `/* *​/` comments (string and template literals are left alone) so a comment that says "no eval here" is not a violation. */
export function stripComments(code: string): string {
  let out = "";
  let i = 0;
  const n = code.length;
  while (i < n) {
    const c = code[i]!;
    const d = code[i + 1];
    if (c === "/" && d === "/") {
      while (i < n && code[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && d === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      out += c;
      i++;
      while (i < n && code[i] !== quote) {
        if (code[i] === "\\") {
          out += code[i]!;
          i++;
        }
        if (i < n) out += code[i]!;
        i++;
      }
      if (i < n) out += quote;
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

export interface StaticCheck {
  ok: boolean;
  problems: string[];
}

/** The static gate: size, forbidden words and loops, and the two function definitions the contract needs. */
export function checkScriptStatic(code: string): StaticCheck {
  const problems: string[] = [];
  if (typeof code !== "string" || code.trim() === "") return { ok: false, problems: ["empty script"] };
  if (code.length > MAX_SOURCE_CHARS) problems.push(`script too long (${code.length} > ${MAX_SOURCE_CHARS} chars)`);
  const stripped = stripComments(code);
  const words = new Set<string>();
  for (const match of stripped.matchAll(FORBIDDEN_WORDS)) words.add(match[0]);
  for (const word of words) problems.push(`forbidden word: ${word}`);
  for (const { re, what } of FORBIDDEN_PATTERNS) if (re.test(stripped)) problems.push(`forbidden construct: ${what}`);
  for (const name of ["reflex", "dmn"]) {
    if (!new RegExp(`function\\s+${name}\\s*\\(|(?:var|let|const)\\s+${name}\\s*=`).test(stripped)) problems.push(`the script must define function ${name}(snap, mem)`);
  }
  return { ok: problems.length === 0, problems };
}

export class SandboxLoadError extends Error {
  constructor(readonly problems: string[]) {
    super(`script rejected: ${problems.join("; ")}`);
    this.name = "SandboxLoadError";
  }
}

export type SandboxFaultKind = "exception" | "timeout" | "invalid";
export interface SandboxFault {
  kind: SandboxFaultKind;
  message: string;
}
export interface CallResult {
  action: ReflexAction | null;
  fault: SandboxFault | null;
  /** The bag was over its limit (or not pure JSON) and was wiped. */
  memReset: boolean;
  /** Microseconds the whole call took, JSON in and out included. */
  us: number;
  /** The call outran the 5 ms budget without the vm having to cut it (the gate rejects such a script). */
  slow: boolean;
}

/** Runs inside the context, once: freezes the intrinsics a script could scribble on and swaps `Math` for the read-only one. */
const PRELUDE = `
"use strict";
(function () {
  var m = Math, safe = {};
  ["abs", "min", "max", "floor", "ceil", "round", "trunc", "sqrt", "hypot", "atan2", "atan", "sin", "cos", "tan", "acos", "asin", "pow", "sign", "exp", "log"].forEach(function (k) { safe[k] = m[k]; });
  safe.PI = m.PI;
  Math = Object.freeze(safe);
  [Object, Array, String, Number, Boolean, JSON].forEach(function (c) { try { Object.freeze(c.prototype); } catch (e) {} });
})();
var __mem = {};
function __deepFreeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) { Object.freeze(o); var ks = Object.keys(o); for (var i = 0; i < ks.length; i++) __deepFreeze(o[ks[i]]); }
  return o;
}
function __call(which, text) {
  var snap = __deepFreeze(JSON.parse(text));
  var fn = which === "reflex" ? reflex : dmn;
  var out = typeof fn === "function" ? fn(snap, __mem) : null;
  var memReset = false;
  try {
    var memText = JSON.stringify(__mem);
    if (memText === undefined || memText.length > ${MAX_MEM_CHARS}) { __mem = {}; memReset = true; }
    else __mem = JSON.parse(memText);
  } catch (e) { __mem = {}; memReset = true; }
  var outText = out === undefined ? "null" : JSON.stringify(out);
  return JSON.stringify({ a: outText === undefined ? null : JSON.parse(outText), r: memReset });
}
`;

const nowUs = (): number => Number(process.hrtime.bigint()) / 1000;

export class ScriptSandbox {
  private readonly ctx: vm.Context;
  private readonly runner: vm.Script;
  private readonly bag: { __w: string; __s: string };

  private constructor(readonly source: string) {
    const bag = Object.create(null) as { __w: string; __s: string };
    this.bag = bag;
    this.ctx = vm.createContext(bag, { codeGeneration: { strings: false, wasm: false } });
    this.runner = new vm.Script("__call(__w, __s)", { filename: "reflex-call.js" });
  }

  /** Compile and load `source`; throws `SandboxLoadError` for anything the static gate or the first run refuses. */
  static load(source: string): ScriptSandbox {
    const check = checkScriptStatic(source);
    if (!check.ok) throw new SandboxLoadError(check.problems);
    const sandbox = new ScriptSandbox(source);
    try {
      new vm.Script(PRELUDE, { filename: "reflex-prelude.js" }).runInContext(sandbox.ctx, { timeout: 50 });
      new vm.Script(source, { filename: "reflex-script.js" }).runInContext(sandbox.ctx, { timeout: 50 });
      const shape = vm.runInContext("typeof reflex === 'function' && typeof dmn === 'function'", sandbox.ctx);
      if (shape !== true) throw new SandboxLoadError(["reflex and dmn must both be functions"]);
    } catch (error) {
      if (error instanceof SandboxLoadError) throw error;
      throw new SandboxLoadError([`load error: ${(error as Error).message}`]);
    }
    return sandbox;
  }

  /** Wipe the `mem` bag (a new generation, a new version). */
  reset(): void {
    try {
      vm.runInContext("__mem = {};", this.ctx, { timeout: TICK_TIMEOUT_MS });
    } catch {
      // the context is damaged beyond a wipe: the next call will fault and the runtime falls back
    }
  }

  /** One evaluation. Never throws: every failure is a `fault` and a null action. */
  call(kind: ScriptKind, snap: ReflexSnapshot): CallResult {
    const started = nowUs();
    const done = (partial: Partial<CallResult>): CallResult => {
      const us = nowUs() - started;
      return { action: null, fault: null, memReset: false, us, slow: us > TICK_TIMEOUT_MS * 1000, ...partial };
    };
    let raw: string;
    try {
      this.bag.__w = kind;
      this.bag.__s = JSON.stringify(snap);
      raw = String(this.runner.runInContext(this.ctx, { timeout: TICK_TIMEOUT_MS }));
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      return done({ fault: { kind: /timed out/i.test(message) ? "timeout" : "exception", message: message.slice(0, 200) } });
    }
    if (raw.length > MAX_OUTPUT_CHARS + MAX_MEM_CHARS) return done({ fault: { kind: "invalid", message: "output too large" } });
    let parsed: { a: unknown; r: boolean };
    try {
      parsed = JSON.parse(raw) as { a: unknown; r: boolean };
    } catch (error) {
      return done({ fault: { kind: "exception", message: `unreadable output: ${(error as Error).message}` } });
    }
    if (JSON.stringify(parsed.a ?? null).length > MAX_OUTPUT_CHARS) return done({ memReset: parsed.r, fault: { kind: "invalid", message: "action too large" } });
    const checked = validateAction(parsed.a, kind);
    if (!checked.ok) return done({ memReset: parsed.r, fault: { kind: "invalid", message: checked.error } });
    return done({ action: checked.action, memReset: parsed.r });
  }
}
