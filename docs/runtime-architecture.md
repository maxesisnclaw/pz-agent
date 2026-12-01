# pz-agent runtime

A standalone TypeScript daemon (Bun) that drives the local Project Zomboid client through the Java Bridge
(`docs/bridge-api.md`). Three layers share one process:

```
                owner / viewer ── HTTP + Bearer ──► control server :18899  (also serves the console at GET /)
                                                     │ policy · directive · pause · logout · live stream
 PZ client ◄── Java Bridge :18799                    ▼
              ▲        ┌───────────────┐  events (merged, single-flight)   ┌─────────────────┐
              │        │  L0 / L1      │ ────────────────────────────────► │  L2 brain       │
              └────────│  local engine │ ◄──── tools (Guarded Intent) ──── │  pi session     │
             /state …  │  250-500 ms   │                                   │  (any OpenAI-   │
                       └───────────────┘                                   │   compatible    │
                                                                           │   endpoint)     │
                                                                           └─────────────────┘
```

* **L0 reflexes** (no LLM): zombie inside the warning distance, curfew window, hunger/thirst/bleeding, the desperate
  red line (`safe_logout`).
* **L1 skills** (no LLM): `shelter_and_lock`, `scavenge_nearby`, `scavenge_neighborhood`, `unload_to_base`,
  `maintain_needs`, `read_book`, `watch_tv`, plus the zero-cost side scan for the wishlist and treasure table.
* **L2 brain** (LLM): an `@earendil-works/pi-coding-agent` session with a byte-constant system prompt and only the
  game tools (`submit_plan` first). It is woken only by merged events and never touches the game except through L1.

Since V2 stage 4 the body is run by **three layers with three clocks** (details: "V2 stage 4" below):

```
 L2 brain (text-only, llmCalls = 1)   30-60 s tactics and survival planning; after every death it rewrites the script below, asynchronously
        │  submit_plan                                                           ▲ evolveAfterDeath (own request, never the main history)
 4 Hz script layer  reflex-script/   sandboxed JS the runtime hot-swaps:  reflex(snap, mem)  every ~250 ms while a plan runs / is awaited
        │  one whitelisted action                                                  dmn(snap, mem)    every ~250 ms when idle and reflex is silent
 60 Hz spine (Bridge 0.7.0, Java)     physics input, kite-and-crush melee, fence kills, 3D stairs A*, bleed / collision hardware fuses
```

## Layout

```
runtime/
  src/
    config.ts          .env + env loading                    bridge-client.ts   typed HTTP client + BridgeError
    llm.ts             endpoint, key, model, limits          l2-model.ts        the endpoint as a pi provider
    policy.ts          policy schema, locks, change stamps   bridge-types.ts    reply shapes + BridgeApi interface
    items.ts           item classes, wishlist/treasure match world.ts           geometry, wall-aware threats, compact state
    guard.ts           Guarded Intent ticket check           opportunistic.ts   side scan (wishlist / treasure)
    l1-engine.ts       tick loop, L0 reflexes, task runner   events.ts          event queue + merge
    skills/            shelter · scavenge · neighborhood · unload · needs · read · tv · context (walk/transfer/wait helpers)
    l2-brain.ts        event loop, safe-point compaction     l2-tools.ts        the 13 game tools (typebox)
    pi-session.ts      createAgentSession wrapper            prompt.ts          SYSTEM_PROMPT (constant; re-exported by l2-brain.ts)
    chat.ts            typing delay + outbox                 alerts.ts          owner alert log (+ push listeners)
    feed.ts            action / public-chat / owner feed     explored.ts        explored-buildings ledger
    briefs.ts          plain-Chinese task briefs             safehouse.ts       "set safehouse here" storage scan
    view.ts            character view, radar model, strategy view for the console
    shift.ts           per-shift report numbers              broadcast.ts       what /overlay and /standby are shown
    obs-controller.ts  OBS WebSocket v5 scene switcher + streaming requests
    livehime-ipc.ts    Bilibili Livehime OBS IPC (pipe, role mutex) + stream link
    bilibili-danmaku.ts  Bilibili live-room danmaku (WBI, packet frame, client) + the host / audience trust boundary
    maintainer-ping.ts   content-free "come and take a look" doorbell (cooldown, Intake POST) pressed via submit_plan.ping_maintainer
    control-server.ts  control HTTP + console page + live stream   daemon.ts / main.ts   wiring + entry
    token-cost.ts      rolling 24 h spend ledger
    body.ts            the lease on the bridge's 60 Hz cerebellum (/ctl/intent, /ctl/state, /ctl/release)   terrain.ts   pure readers of /topology /sectors /fences
    map-ledger.ts      this life's map: entered / searched out / locked / clues / what home holds          changelog.ts  release notes of the overlay's version card
    (runtime/changelog.json is the card's text, read once when the daemon starts)
  src/reflex-script/   the 4 Hz hot-swappable script layer (V2 stage 4)
    types.ts           snapshot shape, the whitelisted actions, validateAction     sandbox.ts   node:vm sandbox: static scan, 5 ms timeout, frozen snap, mem bag
    snapshot.ts        builds the snapshot from /state + /ctl/state + /sectors      default-script.ts   the factory script v0
    gate.ts            the 4 Hz simulator + the two-layer gate (public 8 + held-out 4)   store.ts   versions, active.js, meta.json, rollback accounting
    runtime.ts         the running engine: fault fuse, hot swap, counters           evolver.ts   the async single-flight evolution after a death
    pilot.ts           snapshot per tick + the driver that carries answers out      surface.ts   the read model of /control/status.reflex and /control/reflex
  public/              index.html · app.js · styles.css   (the console; zero build, served by control-server.ts)
                       overlay.html/.js/.css · standby.html/.js/.css · live.js/.css   (stream pages for OBS browser sources)
  test/                bun test (fake bridge in fake-bridge.ts, DOM-driven page tests with happy-dom)
  scripts/             llm-probe.ts (live endpoint probe), seed-policy.ts (write data/policy.json)
scripts/               bridge-client.ps1 (dot-source HTTP helpers), generate-obs-scene.ps1 (OBS scene collection draft),
                       obs-probe.ts (talk to a running OBS), pz-shot.ps1 (grab the client window)
bridge/                the Java agent: src/, build.ps1, launch.ps1, env.ps1
```

## Configuration (`runtime/.env`, git-ignored)

Copy `runtime/.env.example` to `runtime/.env`. Only three keys are required.

| key | default | meaning |
|---|---|---|
| `PZ_LLM_BASE_URL` | – (required) | OpenAI-compatible base URL, e.g. `https://api.deepseek.com/v1` |
| `PZ_LLM_API_KEY` | – (required) | key of that endpoint |
| `PZ_LLM_MODEL` | – (required) | model id sent in the request body |
| `PZ_LLM_CONTEXT_WINDOW` / `PZ_LLM_MAX_OUTPUT_TOKENS` | `128000` / `8192` | the model's real limits; a too-small window makes compaction fire too late |
| `PZ_LLM_THINKING_FORMAT` | `deepseek` | `deepseek` (`reasoning_content`), `openai` (`reasoning`) or `none` |
| `PZ_LLM_REASONING_REPLAY` | `true` | the endpoint rejects an assistant turn without its reasoning content |
| `PZ_LLM_SESSION_HEADER` | `X-PZ-Session` | header carrying the stable install id (some endpoints use it for prompt-cache affinity) |
| `PZ_PRICE_INPUT_PER_M` … `PZ_PRICE_CACHE_WRITE_PER_M` | `0` | USD per 1M tokens, as the provider bills them |
| `PZ_CURRENCY_RATE` / `PZ_CURRENCY_SYMBOL` | `1` / `$` | display currency of the 24 h figure: `local = usd * rate` |
| `PZ_BRIDGE_URL` | `http://127.0.0.1:18799` | Java Bridge |
| `PZ_CONTROL_HOST` / `PZ_CONTROL_PORT` | `0.0.0.0` / `18899` | control surface |
| `PZ_CONTROL_TOKEN` | – (required) | Bearer token of the control surface |
| `PZ_DATA_DIR` | `runtime/data` | `policy.json`, the generation ledger, `logs/runtime.jsonl`, pi session state |
| `PZ_THINKING_LEVEL` | `low` | pi thinking level of the L2 session |
| `PZ_COMPACT_SOFT_RATIO` | `0.6` | context share at which a compaction starts (the model's real `PZ_LLM_CONTEXT_WINDOW` is never shrunk) |
| `PZ_COMPACT_SOFT_TOKENS` | `240000` | absolute context size at which a compaction starts: the trigger is `min(window * ratio, this)`; `0` = ratio only |
| `PZ_COMPACT_KEEP_RECENT_TURNS` | `4` | newest turns a compaction keeps verbatim (the token floor below may keep more) |
| `PZ_COMPACT_KEEP_RECENT_TOKENS` | `4000` | recent conversation kept verbatim by a compaction |
| `PZ_HEARTBEAT_MS` | `600000` | idle heartbeat event |
| `PZ_TICK_MS` | `350` | L0/L1 tick |
| `PZ_RESPAWN_DELAY_MS` | `30000` | death → next generation countdown (the safe logout starts with it; the stream stays on `PZ-Standby` throughout) |
| `PZ_REFLEX_EVOLVE` | `true` | after a death the live 4 Hz script is rewritten by the model in the background (own request, same endpoint, no effect on the respawn); `false` / `0` / `off` switches the automatic evolution off (tests, offline) |
| `OBS_WS_URL` | – (off) | e.g. `ws://127.0.0.1:4455`; unset = scene control does nothing |
| `OBS_WS_PASSWORD` | – | obs-websocket password (leave unset when OBS has authentication off) |
| `OBS_SCENE_AI` / `OBS_SCENE_HUMAN` / `OBS_SCENE_STANDBY` | `PZ-AI-Live` / `PZ-Human-Live` / `PZ-Standby` | scene names to switch to |
| `PZ_LIVEHIME_IPC` | `false` | `true` = talk to Bilibili Livehime's OBS IPC channel; off means the module is never started |
| `PZ_LIVEHIME_PIPE` | `\\.\pipe\livehime_obs_plugin_ipc_channel` | the pipe name; change only for a test endpoint |
| `PZ_BILIBILI_ROOM_ID` | – (off) | Bilibili live room to read danmaku from; empty = the module is never started |
| `PZ_BILIBILI_SESSDATA` | – | optional login cookie: real nick names and uid; without it the socket joins anonymously (`uid: 0`) |
| `PZ_BILIBILI_BUVID3` | – | optional device id; fetched from `finger/spi` when absent |
| `PZ_BILIBILI_HOST_UID` | – | optional uid of the streamer: its danmaku is the streamer speaking (see "Bilibili live danmaku") |
| `PZ_PING_URL` | – (off) | endpoint of the maintainer doorbell (a standard Intake `POST /api/intake/push`); empty = a press is only logged |
| `PZ_PING_TAG` | `pz-agent:ping` | routing tag the receiver files the signal under |
| `PZ_PING_TOKEN` | – | optional bearer token (sent only as the `Authorization` header; never logged or shown in the status) |
| `PZ_PING_COOLDOWN_SEC` | `600` | minimum seconds between two signals |

Every request carries the install's stable session id (`data/session-id.txt`) in `PZ_LLM_SESSION_HEADER`, so the
endpoint's prompt cache stays attached across restarts.

## Run

```powershell
cd runtime
bun install --linker=hoisted --backend=copyfile      # Windows: avoids <SYMLINKD> errors
bun test                                             # unit tests (no network, no game)
bun run typecheck                                    # tsc --noEmit over src, test, scripts
bun run start                                        # = bun run src/main.ts; Ctrl-C or POST /control/shutdown stops it
bun run scripts/llm-probe.ts                         # live endpoint probe: timing + token/cache fields + compaction
bun run scripts/seed-policy.ts patch.json            # write data/policy.json ("safehouse":"here" = current /state)
```

Start order for a live session: bridge running → client in-game → seed/edit policy → daemon. The daemon reads
`policy.json` at start; edits afterwards (file or API) apply immediately. A policy whose safehouse belongs to another
character makes L0 try to walk there — L1 refuses targets farther than 150 tiles (the loaded-map limit) and escalates.

## Policy (`data/policy.json`, hot-reloaded)

| field | meaning |
|---|---|
| `safehouse` | `{name, x, y, z, radius, buildingId?}`; "at home" = inside `buildingId`, else within `radius` tiles |
| `curfew` | `{enabled, startHour, endHour}`, game hours, may wrap midnight; forced by L0 while `enabled` |
| `focus` | `scavenge` (default) \| `organize` \| `rest`; anything but `scavenge` makes Guarded Intent refuse both scavenging skills |
| `scavengeRadius` | max tiles from the safehouse for autonomous scavenging (default 80) |
| `tvSchedule` | `{enabled (default true), untilDay (9), volume (0.15), channel ("Life and Living")}` |
| `noSmashGlass` | default true; the bridge has no smash action at all, this records the owner's rule |
| `locks` | booleans per strategy item (`focus`, `scavengeRadius`, `wishlist`, `curfew`, `tvSchedule`, `noSmashGlass`): a locked item can only be changed by the owner |
| `changeMeta` | per item `{updatedBy:"user"\|"assistant", updatedAt, reason, verb?}` |
| `scavengeIgnore[]` | regexes of items the scavenger leaves (rubbish, paperwork) |
| `minZombieClearance` | warning distance (same-floor zombies) for L0, Guarded Intent and walk guards |
| `needs` | stat levels (0..1) for soft/urgent eating and drinking |
| `storageMap` | `routes[]` `{id,label,accepts[ItemClass],containerTypes[],containerKeys?[]}`, `fallback`, `vehicleKeepBlacklist`, `carryKeepPatterns`, `dryFoodPattern` |
| `wishlist[]` | `{id, match(regex), maxCount, mode:"auto_grab"\|"ask_l2", addedBy, label?}` |
| `treasureFilter[]` | `{id,label,match}`; defaults include sledgehammer, generator magazine, fire axe, crowbar, big bag, suture needle, car key, gas can |
| `hardSafety` | `banMicrowave`, `stoveMustBeOff`, `forbiddenApplianceTypes`, `autoLogout{enabled, bodyHealthBelow, bleedingPartsAtLeast, bleedingBodyHealthBelow, threatRadius}` |

Updates merge object fields, replace arrays and `null`s, are validated as a whole (a bad patch changes nothing), bump
`version`, are persisted atomically and reach L2 as a `[POLICY_UPDATE]` event at the end of its next batch. An owner
edit applies to every item and is stamped `updatedBy:"user"`; the assistant may only touch the six strategy items —
a patch that touches a locked one is refused as a whole with `field_locked`.

## L0 / L1 behaviour

* **Tick** (350 ms): `/health` + `/state`, chat poll every second, then reflexes in this order:
  1. *desperate* (badly hurt and a zombie hunting the character within `threatRadius`, or the way home failed twice
     under threat) → `safe_logout`;
  2. *curfew* or *zombie inside the clearance* while not locked in the safehouse → `shelter_and_lock` (priority 100:
     pre-empts and aborts anything else; retreat walks use clearance 0); failures back off exponentially in the
     cooldown ledger and are escalated once;
  3. threat while at the locked safehouse → a running non-escape task is aborted;
  4. needs (priority 60): carried food/water/bandages first, then safe food, clean water and bandages from the base;
  5. first-days TV (`watch_tv`, priority 30);
  6. ambient side scan while idle.
* **Wall-aware threats**: `/state.nearestZombies` carries `sameBuilding / sameRoom / visible` (bridge
  `LosUtil.lineClear`). A zombie outside the character's building with no line of sight and not hunting the character
  is *walled off*: it does not trigger the zombie reflex, Guarded Intent or the shelter walk, and the bridge's own walk
  guard skips it (`walk_to` `ignoreWalledZombies`, default on). Bridges that do not send the flags are treated as
  "unknown = threat".
* **Guarded Intent** (`guard.ts`): every L2 order (`start_scavenge`, `start_neighborhood_scavenge`, `start_unload`,
  `go_shelter`, `maintain_needs`, `read_book`) is checked against a fresh `/state`: curfew, zombie within clearance, no
  safehouse, focus, radius, distance from home, another task running. A refusal comes back as data with the live scene
  (`liveState`) and how stale the caller's view was (`staleBy`).
* **Skills**
  * `shelter_and_lock`: walk home, close every open exterior door/window, draw curtains, then close and lock the doors
    from the inside (curtains are skipped as soon as a zombie is inside the clearance). Three passes in the order
    **close → curtains → close+lock**; a curtain walk can push the character into the yard, so the re-entry check after
    every opening matters, and locks come last. "At home but an opening is left" (escalate) and "still outside"
    (failed) are different results; each pass gets its own attempt budget per opening.
  * `scavenge_nearby`: containers within `scavengeRadius` (pinned base boxes, vehicles and appliances excluded),
    zombie/curfew re-check before each box, takes loot (not clothing, not rubbish, not `ask_l2` wishes), stops at 75 %
    carry weight, walks home and (default) runs `unload_to_base`.
  * `scavenge_neighborhood`: one run visits up to `maxBuildings` (default 4) houses — nearest residential loaded house
    within `scavengeRadius` that the ledger has not ruled out (`cleared`, `locked_all`, `skipped_danger` for 30 min);
    zombie recon (≥ 2 inside, ≥ 3 around, ≥ 4 total → `skipped_danger`), entry only through an unlocked door or an
    unlocked, unbarricaded, unsmashed window (`climb_window`; no glass is ever smashed), containers and floor piles
    inside the footprint on the entry floor, 75 % load → home → unload → next house; a house searched to the end is
    `cleared`, a partial one stays `unvisited`. The ledger is `data/explored-buildings.json`.
  * `unload_to_base`: routes items by class through `storageMap` (pinned keys first, then type order), overflows into
    the fallback box, skips full/locked/forbidden boxes, keeps equipped/favourite/bags on the character; leftovers
    escalate to L2. The source may be a vehicle container (`vehicle:<id>:<part>`); a locked car ends the task as
    `escalate` / `vehicle_locked`.
  * `watch_tv`: `tvSchedule.enabled` and game day ≤ `untilDay`, inside 05:50–06:35, 11:50–12:35 or 17:50–18:35 with at
    least 9 minutes left, nothing at priority ≥ 30 running and no zombie in the clearance: walk home if needed, pick the
    nearest TV inside the safehouse, refuse an unpowered one (`no_power`), switch on, tune "Life and Living" at volume
    0.15, wait for the slot to end, switch off. One viewing per slot and day.
* **Side scan** (`opportunistic.ts`): runs over container listings the skills already fetched. `auto_grab` takes wished
  items up to `maxCount` and 75 % load (only outside the safehouse, never while threatened); `ask_l2`, a full load and
  treasure hits raise `[OPPORTUNITY]` / `[SPOT]` once per item.

## L2 brain

* System prompt: `src/prompt.ts` — role, runtime model, full autonomy while the owner is away (decide on the spot,
  never wait for an answer, brief the owner in one or two plain-Chinese lines; only irreversible red lines are "save the
  character first, notify after"), safety red lines (never smash glass), player-voice few-shot (silent in the public
  chat by default). No clock, coordinates or policy values: pi's effective prompt is byte-identical across sessions and
  days (tested; the daemon logs its sha256 at start).
* Tools (coding tools disabled, `tools` allow-list = these; see `GAME_TOOL_NAMES` in `l2-tools.ts`): `submit_plan`,
  `discover_interactions`, `list_craft_recipes`, `inspect_surroundings`, `get_world_snapshot`, `say_chat` (human typing
  delay), `play_emote`, `update_wishlist`, `update_strategy`, `safe_logout`, `push_alert`. The whole-task macros of the first
  design (`start_scavenge`, `go_shelter`, …) are gone; their place is the plan.
* `update_strategy {reason, focus?, scavengeRadius?, wishlistAdd?, wishlistRemoveIds?, tvEnabled?, curfew?,
  noSmashGlass?}`: edits the unlocked strategy items; any locked target refuses the whole call with
  `{ok:false,error:"field_locked",fields:[…]}`, a bad value answers `invalid` with the issues, success stamps
  `changeMeta` and writes one feed line.
* Events: `[CHAT] [TASK_DONE] [TASK_ESCALATION] [OPPORTUNITY] [SPOT] [L0] [POLICY_UPDATE] [DIRECTIVE] [DANMAKU] [HEARTBEAT]`,
  coalesced for 800 ms, merged into one user message (`[EVENTS stateSeq=N]`, policy updates last, heartbeats dropped
  when anything real is waiting), fed to `session.prompt()` — single flight, no re-entry. While AI control is paused,
  events wait.
* **Background compaction** (pi auto-compaction is off). Past `min(window * PZ_COMPACT_SOFT_RATIO, PZ_COMPACT_SOFT_TOKENS)` the brain does
  not stop and does not wait for the character to get home: (1) the cut is locked at once (the newest `PZ_COMPACT_KEEP_RECENT_TURNS`
  turns stay verbatim; pi's `prepareCompaction` decides the exact entry), and the old part is handed to pi's own summary generator in
  the background — **at most one job at a time**, dropped if the brain stops or a stop-the-world compaction replaces the context;
  (2) while it is written the brain keeps answering on the old context and the old prefix cache, new turns append as usual; (3) when the
  summary exists, one request with the context the next run will start from (system prompt + tools, the summary, the kept turns and
  everything written meanwhile) is sent with `max_tokens: 1` and thrown away, so the provider has prefilled/cached the new prefix before
  the swap; (4) at the next run boundary (never mid-run) `sessionManager.appendCompaction(...)` + pi's finalized-context refresh replace
  the context in one synchronous step. The compaction entry sits at the end of the branch and points at the cut, which is exactly pi's
  projection `[summary] + everything from the cut on`: turns written during the summary are kept, never lost. `GET /control/status`
  shows `l2.backgroundCompaction` while it runs and `l2.compactions[]` with `mode: "background"`, `summaryMs`, `prewarmed`,
  `addedDuringSummary`. A session that cannot do it (a pi without the hooks, nothing worth cutting) falls back to the older
  **safe-point** path: `POST /control/compact_when_safe` or the same threshold only raises a flag, and `session.compact()` runs when the
  character is at home, idle, no zombie inside the clearance and AI control is active; a failed attempt retries after 30 s.
* **One model call per run.** `submit_plan` returns `terminate: true` when the plan was accepted, so pi ends the run after the tool batch
  instead of feeding the result back for a closing sentence (measured live 2026-11-29: every run was `llmCalls=2`, doubling latency and
  cache reads). A refused plan keeps the run going so the model can fix it. The plan's one-line `reason` is the feed's decision line.
* **Soak r3 → r4 fixes (bridge 0.5.3).** (1) A bleeding character always finds cloth: `maintain_needs{bandage}` without a dressing tears a
  carried spare garment or sheet; else takes a dressing or a tearable garment from a box / corpse / floor pile within two tiles
  (`containers(2, {includeCorpses, includeFloor})`, skipping anything with dirt + blood ≥ 70, which tears into dirty rags); else takes the
  least important worn cotton garment off (`rip_clothing{allowEquipped:true}` → `step:"unequip"`, idle, again → `step:"rip"`; never shoes,
  bags, hats) and tears that; up to three garments when the rags come out dirty. `rip_clothing{itemId}` on a worn garment does the
  take-off by itself. (2) `plan-dag.ts`: an unwritten `zombie_2plus` / `bleeding` exit under a `shove_or_fight` default compiles to
  `ask_l2:kite_sprint` (with a note to the model) instead of inheriting the fight; an explicit `ask_l2:shove_or_fight` is respected; the
  default-mode emergency path reads the node's own exit instead of the bare default; a held (`hold_and_finish`) answer on two zombies is a
  sprint. (3) The log line's `t`/`event` come first and are never overwritten: a payload `event` is kept as `data_event` (the executor's
  `plan_wake_l2` carries the plan event there). (4) `readAutopsy` repairs instead of rejecting: a cut-off answer is read field by field, a
  banned/conditionless `instead` drops only the lesson, a missing `experimentResult` becomes "本代未能验证…"; `autopsy_rejected` now
  carries the issues and the tail, `autopsy_repaired` says what was fixed.
* **Plan steps added in 0.5.2.** `rip_clothing{itemId?}` tears a carried, not-worn cotton garment or sheet into `Base.RippedSheets`
  (bridge `POST /action/rip_clothing`); `maintain_needs{bandage}` with nothing to dress with does it by itself and then bandages, so a
  character without bandages no longer bleeds out beside a wardrobe. *(The 0.5.x `fight_nearest` — an HTTP loop of single swings, stomps and walks with
  its hold / approach / weak-weapon rules — and the blind `walk_to` retry with its `diagnosis` notes are gone in V2: see "V2: the 60 Hz body" below; the names
  `fight_nearest` and `flee` only survive as aliases the plan compiler maps to `combat`.)*
  `loot_nearby` stops at 85 % of the carry limit and never takes an item that would exceed the limit.

* **Native interaction layer (bridge 0.6.0).** The plan is no longer limited to the fixed actions: any item (a can, medicine, a book, a flashlight, a wet
  garment, a bottle, a watch) or world object (sink, stove, light, curtain, furniture, a car) can be looked up with `discover_interactions` and done with a plan
  step `interact`; any B42 recipe the character can make is looked up with `list_craft_recipes` and done with a step `craft`. Both look-ups are read-only and
  on demand (nothing is pushed every wake: a menu costs 2–10 ms on the game thread, a whole recipe scan 4–9 ms).
  * `discover_interactions {itemId} | {x,y,z?}` → the bridge's `/interact/options`, flattened and denoised by `src/interact-view.ts`: submenu headers become a
    `窗户 > 关闭窗帘` style label, walk-to / sit-on-ground / put-into-box / the crafting-window shortcut and the entries that need the mouse or the keyboard
    (`needs_cursor`, `needs_input`) are left out (counted as `skippedNeedingMouseOrKeyboard`), at most 14 entries, unavailable ones last and few with the game's `reason`;
    `kind: panel | destructive` is said on the entries that open a window or really break something.
  * `list_craft_recipes {scope?: canPerform|available, limit?}` → `/craft/recipes`: `name` (for the plan), `displayName`, `category`, `timeTicks`, `needs`, `makes`.
  * Plan steps: `interact{target:{itemId}|{x,y,z?}, path:[…], fn, label?}` and `craft{recipe, keyItemId?, label?}` (`plan-dag.ts`; the model writes them in the
    nested or flat shape, a path may be text like `"1.3"`). The step label on the screen is the game's own word for the entry (`关闭窗帘`) or `制作<recipe's display name>`; anything that
    reads like an engine name (`ISWorld…`, `onToggle…`, `MakeNewspaperHat`, a dotted or snake_case word) is replaced by `动手操作一下` / `动手制作`, so `/overlay` never shows it.
  * Execution (`dag-executor.ts`): `interact` calls `/interact/invoke` with `target, path, expectFn: fn`. A menu that moved on (`option_changed`) is searched again by `fn` (the entry with
    the same label first) and pressed once more at its new path; `not_available` blocks the step with the game's `reason` in the wake note; `unsupported_interactive_input` is a plain-words block.
    A queued action is waited out (`currentActions` empty); a panel entry keeps its window up for `PANEL_DWELL_MS` (2 s) after the step's own work so it can be read. `craft` calls `/craft/start` and waits the queue out.
  * **UI lifecycle.** The bridge's `uiToken` of a step is kept in the step's scope; the windows it names are closed with `/interact/close_ui` when the step ends, when an event cuts it, when a new plan replaces
    it (`load`) and on `stop` — and only those tokens: the HUD and anything another step or a person opened are never touched.
* **`bandage_now`** (「先原地止血」, a seventh word for `ask_l2:<while-thinking>`; aliases `bandage`, `stop_bleeding`, `dress_wound`): the thinking gap of a bleeding character. With no standing, reachable zombie
  within 2.5 tiles (`BANDAGE_SAFE_RADIUS`; a knocked-down one does not count) and a dressing in the pack it calls `/action/bandage` at once, without waiting the ~10 s the model needs (one carried spare garment is torn
  first when there is no dressing; nothing worn or lying around is touched). With a zombie inside 2.5 tiles it turns into a short sprint (`kite_sprint`) instead and does not bandage. The prompt tells the model to
  keep 2 rags in the pocket from early on and to hang `bleeding: ask_l2:bandage_now` on any step that can get the character bitten or scratched.

* **Route A (bridge 0.6.1): the life-side buttons are gone, the game's own menus are the way to live.** Where the paragraphs above name the plan
  steps `maintain_needs`, `rip_clothing`, `wear_clothing`, `equip_weapon` or `watch_tv`, read: retired.
  * **A hard cut of the plan's action surface** (`DAG_ACTION_TYPES`, `compilePlan`, the `submit_plan` schema): the physical, real-time primitives stay
    (`door`, `climb_window`, `loot_nearby`, `store_loot`, `wait`; walking and fighting became the V2 orders below), `maintain_needs` is now the pure first-aid step
    `bandage` (no eating or drinking in it), and `sleep` stays (below). Eating, drinking, wearing, tearing, holding a weapon, the television — and
    everything else — are `interact` (the game's right-click entry) or `craft`. A plan that still writes one of the five retired types is refused with
    `REMOVED_ACTIONS[type]`: the way to say it now. Internal callers keep using the old bridge endpoints (`/action/wear_item`, `/action/rip_clothing`,
    `/action/equip_weapon`): the default-mode `loot_more` puts on missing clothes, `bandage` tears cloth when it has no dressing, `combat` takess the best weapon.
  * **Safe-state prefetch, zero extra model round trips** (`prefetch.ts`, called by `readSituation`). While the character is *safe* — no zombie within 6 tiles that
    a swing could reach (`meleeReachable`) or that is hunting it (`targetsPlayer`), no placement cursor (`/state.placementCursor`), not asleep — the picture reads, locally:
    1. the menu of one representative of every kind of carried / worn thing, grouped by `(fullType, worn, wet, sealed/open, empty)`, at most 12 groups (food, drink, medicine, wearables and wet clothes first; worn things last);
    2. the world menu of the furniture around, merged by square from `/nearby/fixtures`, `/nearby/tvs` and `/nearby/beds`, at most 6 squares, one of each kind first (water, stove, light, television, bed, washer, …), a microwave and a toilet never;
    3. the recipes the character can make right now (`GET /craft/recipes?scope=canPerform&limit=15`), without the one that smashes glass.
    Menu requests go one at a time (`/interact/options`), one per frame at most (16 ms apart, only after a menu the game really built), and the whole prefetch stops after 2.5 s. Interface noise is filtered
    (`interact-view.ts`: favourite / unwanted / no-recipes, walk-to, sit-on-ground, put-in-box, the crafting-window shortcut, throwing away, the second hand, the fluid windows, "inspect", anything unavailable or destructive,
    placement and text entries, the microwave). Every entry that is left gets a short number `#1`, `#2`, … for this one picture, stored in `Situation.interactions` (`"#1" → {target, path, fn, label, class, needs?}`) and listed in `knownKeys.interactionRefs`.
    In a fight (the character not safe) none of this runs: 0 ms, 0 menu requests, 0 extra tokens, the older plain lists (`能换的武器`, `能穿的衣物`, `附近设施` with coordinates) are what is shown.
    The picture renders them compactly, in the game's own words (the object's name in front of a submenu entry is dropped, `吃 > 全部` reads `吃·全部`):
    ```
    随身物品（括号里是物品编号；#号是这一轮现成能做的事，要做就写 {"type":"interact","ref":"#n"} …）：
     - 泡菜（编号 1606661683）：#1 吃·全部 / #2 吃·1/2 / #3 吃·1/4
     - 汗衫〔未穿〕（编号 437802425）：#11 穿上 / #12 撕开衣服
     - 平装书: <轻率>Karen Taylor 著〔书〕（编号 1218056896）：#16 阅读
    随身还有（没有现成操作）：塑料杯(空)、身份证: …
    附近设施（#号同样直接写 interact 的 ref；开着的灶、灯用完记得关）：
     - 白色立式水槽（2157,6088，有水，2.1 米）：#8 饮用 / #9 灌满全部 / #10 灌满·塑料杯(空)
     - 绿色烤箱（2160,6090，开着，3 米）：#12 关闭 / #13 调烤箱旋钮（可带 oven）
     - 廉科牌电视机（2153,6086，开着，5.7 米）：#16 看电视
    可做配方（写进 craft 的 recipe 的是前面的名字）：OpenHotdogPack（打开热狗包装）
    ```
    Measured on the real B42.22.2 client (`logs/verify-061/prefetch-bench.json`, 25 runs, 18 menu requests each): the prefetch takes ~0.4 s of wall time and 74 ms of game-thread time in total (a menu is 2.5–5 ms, 0 of 176 steady-state
    builds over 10 ms, the cold ones up to 17 ms), FPS stayed at 57–63 against 60 idle. The engine logs one `situation_prefetch` line per wake (`skipped`, `ms`, `calls`, `menuMsTotal`, `menuMsMax`, `itemClasses`, `fixtures`, `refs`, …).
  * **`interact{ref}`.** The thinking layer writes `{"type":"interact","ref":"#3"}`; `compilePlan` resolves it against the numbers of the picture L2 *was last shown* (`L1Engine.situationText()` keeps the table; `submit_plan` does not re-read menus, it compiles
    against that table, so the numbers a plan writes are the numbers it saw) into the real `target / path / fn / label`. A number that was never shown is refused with the numbers that were. The explicit `{target, path, fn}` spelling stays for what the picture does not show
    (a box's item, a far square; `discover_interactions` finds it). The step label on the screen is the game's own word (`开罐`); `#3` and engine names never reach `/overlay` (a `#n` the author wrote inside a label or reason is dropped).
    A microwave is refused whatever way it is written (the owner's rule).
  * **Feeds** (bridge 0.6.1, `docs/bridge-api.md`): `interact` also takes `placeAt:{x,y,z?}` (a placement entry), `inputText` (a rename box), `oven:{toggle?, want?:"on"|"off", temp?, timer?}` (the stove dial, optional) and `confirm` (set by itself for an entry that waits for a yes/no).
    The executor reads the stove dial's report back (`/interact/ui_status`), says `没通电` as a blocked step when the stove has no electricity, keeps the dial up for `PANEL_DWELL_MS` and closes it by its own `uiToken` — the HUD is never touched.
    The television's device panel is only a dial, so after it opens the set is switched on at volume 0.15 (`/action/tv`) — `看电视` is a numbered entry like any other.
  * **Sleep stays a primitive.** The bridge can answer the vanilla sleep dialog (`confirm`), but the world menu of this client lists no sleep entry on any bed (checked on two floors), so there is no `#number` to press; `sleep{bedKey?}` keeps using `/action/sleep`.
  * **Fight and first-aid fixes from soak-060.** (1) *(Retired in V2: the weak-weapon judgement — `isWeakWeapon`, `worthStabbing`, `WEAK_SHOVE_LIMIT` — belonged to the HTTP fight. The cerebellum decides shove or swing from the weapon's own reach and `shoveBelow`; the executor only puts a carried melee weapon in the hands first when none is usable or it is more than twice as good, `meleeScore` in `skills/combat.ts`.)* (2) An unwritten `bleeding` exit is now `ask_l2:bandage_now` under every
    `default_while_thinking` (it used to inherit it, so a character with a rag in the pocket bled for the ten seconds a model call takes); an explicit exit still wins.
  * **A key of another floor is not made up.** The picture lists only the floor the character stands on, so a plan that went up the stairs (the 0.6 `move_to` with `z:1`; the 0.7.0 navigator walked one floor only, the 0.7.0-stairs navigator walks the stairs itself) and then opened a wardrobe up there named a box that was
    "not in the picture" and was refused, over and over (found in the real run of 2026-11-30: a character spent eight minutes unable to take the jeans in its own bedroom). `knownKeys.floor` is the current floor; an engine key (`obj:x,y,z:…`,
    `door:x,y,z:…`) that names another floor is accepted and the step itself says if it is not there; a key of this floor that is not in the picture is still refused.
  * **The menu would let the character eat anything.** The bridge's own `/action/eat` never ate raw meat, rotten, tainted, burnt, frozen or poisonous food; the numbered entries come from the game's menu, so the prefetch applies the same rule (`isSafeFood`) and gives no
    number to eat such food (its other entries — cooking, dropping — keep theirs); "all / half / a quarter" is one number; "hold in the right hand" is offered for weapons and tools only.
  * **Real unattended runs** (`logs/verify-061`, `deepseek-v4.1-flash`, no directive, three 10-minute stretches on fresh naked characters): 22 / 30 / 38 model runs of which 50 % / 73 % / 74 % made exactly one model call (the others looked further with `inspect_surroundings`,
    `get_world_snapshot`, `list_craft_recipes`, or re-sent a plan the key check refused). The last run did 17 `interact` steps (9× wear, hold a weapon, tear a shirt into rags, drink at the sink, wash clothes, apply a bandage, open the television's device panel — closed again by its own token) and one `craft` (a satchel from curtain cloth),
    none of its plans was refused for naming a retired button, and the prefetch cost 0.3 s of wall time per wake (15 menu requests) with the game at 60 FPS in every 5-second sample of all three runs.  * **The prompt** (`prompt.ts`) no longer discourages the native menus ("the fixed actions are faster") and says it the other way round: read the `#numbers` and `可做配方` of the picture and hand in one connected plan of 3–5 steps; a "live like a real player" section
    (lights and curtains when home, a can or a cooked meal with the stove turned off after, the sink for water and dirty dressings, wearing what fits, wringing wet clothes, books / television / hand crafts when idle or at night).
* **Underlying simplification (bridge 0.6.2): three mechanisms instead of a pile of patches.**
  * **One seam between two plans: the default-mode action.** There is no pre-wake while the last step still runs, no queue of the next
    plan behind it, no "tail wake" grace period and no cut of a trailing `wait` by a queued plan (all removed: `tailPlan`, `queuedPlan`,
    `plan_tail_wake`, `plan_queued`, `plan_queue_started`, `plan_queue_dropped`, `plan_wait_cut_by_queue`, `queueAfter`, `onTail`). When the
    last step ends `ok` the executor wakes the thinking layer once, with the picture of that moment (the text snapshot; the model never receives an image), and the body
    runs the plan's `dmn` while the model thinks; the plan that comes back **always** takes over on the spot (`load` aborts whatever runs,
    DMN included); a zombie on the character or a new wound ends the DMN first (`plan_dmn_emergency`). `L1Engine.submitPlan` still drops
    the stale `PLAN` wake-ups from the event queue, so only the present picture is acted on. The body never stands frozen in either gap:
    the while-thinking kite (`kite_away` / `kite_sprint`) repeats round after round for as long as something still hunts the character and
    no new plan has arrived (no round limit; a round that returns at once waits 300 ms), and a DMN round that has nothing to do
    (`cautious_drift` already at a wall or with none in reach, `tidy_home` / `loot_more` with nothing left) takes a slow *watch walk*: 3–4.5 tiles
    outdoors, 2–3 indoors, in a heading that turns 135° every round, a short look, then back to where the idle spell began once it is 4 tiles away (`plan_dmn_action {action:"pace"}`).
  * **The watch for live conditions is a pure edge detector** (`live-monitor.ts`, `LiveMonitor`): a `LiveSnapshot` (`pairIds`, `touchIds`,
    `chasingIds`, `seenIds`, `bleedingParts`, `lowEndurance`) is compared with the baseline held by the monitor and only what is **new**
    fires — `zombie_2plus` (two or more in 3.9 tiles, fewer before or a new id stepped in), `zombie_1` (exactly one inside 2 tiles and it is
    new), `bleeding` (a part that was not bleeding), `spotted` (a new chasing id), `zombie_unaware` (a new id in view while nobody chases),
    `low_endurance` (false → true). Every poll moves the baseline on, so a state that was already true can never cut a plan or loop; a loaded
    plan, a stop, and the start of the DMN `rebase` it (at the DMN's start a zombie already on the character stays news). The executor holds no
    other bookkeeping (`knownLive`, `liveHandled`, `inheritLive`, the 1.5 s jump dwell are gone). The price of the model: a zombie that is
    already on the character when a plan loads is not an edge of that plan — the plan was written for that picture.
  * **A step ends on the engine's verdict, not on an empty queue** (`/state.actionSeq` / `recentActions`, `docs/bridge-api.md`, "Bridge 0.6.2").
    `waitActionOutcome(sinceSeq, signal, timeoutMs)` reads the cursor before a step queues something and, while it waits, every action that
    ended `cancelled`/`invalid` since then makes the step `blocked / action_cancelled` (never for the step's own abort); `interact`, `craft`,
    `door`, `climb_window`, `loot_nearby`, `store_loot` and `bandage` all use it, and keep their semantic read-backs (door state, crossed window,
    pack after a craft/transfer, wounds after a dressing). Against a bridge older than 0.6.2 the cursor is `undefined` and they behave as before.

## V2: the 60 Hz body (bridge 0.7.0)

Two clocks, one contract. The thinking layer is a 10–20 s brain; the bridge runs a **60 Hz cerebellum** (`pzagent.cerebellum`, `docs/bridge-api.md` "Bridge 0.7.0")
that walks, finds its way and fights inside the game's own frame. The runtime no longer polls positions, swings single blows over HTTP or retries blind walks:
it hands the cerebellum **one immutable order at a time**, keeps it alive, reads how it ended, and gives the hand back when the next step does not want it.

```
L2 (10–20 s)   submit_plan: enter_building · go_room · go_home · approach · head · combat{clear_pocket|lure_to_fence|hold_doorway|peel_retreat}   (30–60 s orders)
   │
dag-executor   picks the order (body orders) or runs the timed step (door · loot · interact · craft · bandage · sleep · wait)
   │  body.ts: POST /ctl/intent {ttlMs 12000}  →  every 250 ms GET /ctl/state  →  every 4 s the same body again (lease renewal)  →  POST /ctl/release
bridge 0.7.0   Cerebellum: BridgeInputComponent each rendered frame · edge-semantic A* · Combat stances with short-horizon prediction
```

* **The lease (`body.ts`).** `BodyLink.run(intent, signal, {calmMs?, emptyMs?, deadlineMs?})` posts the order with `ttlMs: 12000`, reads `/ctl/state` every
  250 ms, re-posts the *same body* every 4 s (the bridge treats `same kind/stance/anchor/params` as a renewal: the running state machine is kept, only the lease is
  extended) and returns how the order ended: `arrived` (`lastRelease` `nav_arrived`, navigator reason `entered_building` / `reached` / `blocked_short`), `failed`
  (`nav_failed`: `no_entrance`, `unreachable`, `no_building`, `no_room`, `stalled`, …), `calm` (combat: nothing standing or fallen in the pocket for 1.5 s;
  an empty pocket from the start ends after 0.9 s with `sawZombies:false`), `peeled`, `fuse`, `lost` (`human_takeover`, `paused`, `dead`, `lease_expired`, `replaced`,
  `faulted`), `not_adopted` (nothing took the order within 4 s: a paused game) and `timeout`. Orders and releases leave through one chain, in the order they were asked for.
  The timing (`ttlMs`, `renewMs`, `pollMs`, `pendingMs`, `calmMs`, `emptyMs`, `idleMs`) is `BodyTiming`; tests shorten it. What counts as "the pocket" is the bridge's: zombies behind a solid
  wall or a shut door are not in `pocket.tracked` (they are `pocket.walled`), so a fight order with only those left ends after the 0.9 s empty time as `calm {sawZombies:false, walled:n}` (the step is `ok`, code
  `no_reachable_threat`, not a `no_target` block), and a pocket whose zombies are all idle (`pocket.active == 0`: nothing live, nothing fallen within 4.5 tiles) ends after `idleMs` 4 s as `calm {idle:true}`
  (soak-v2: two `clear_pocket` orders stood 45 s at a wall). `world.isShutOut` (indoors, the zombie outside the building with no line) keeps such a zombie out of the thinking gap's "still hunted" test, the live
  picture (`spotted` / `zombie_unaware`) and the menu prefetch's combat skip. The outdoor `cautious_drift` is one long smooth `head` leg of 8–12 tiles (never past the sector's clear distance minus one; a heading
  with 8+ clear tiles first), not a 2–6 tile shuffle every 2.5–3 s; the next plan takes the hand over wherever the walk has got to.
* **Plan action → order.** `move_to` is the low-level fallback (`navigate/goto {x,y}`, `run`, `arrivalRadius`); `enter_building{buildingDefId, allowWindow?}` →
  `navigate/enter_building`; `go_room{room, buildingDefId?}` → `navigate/go_room {roomName, buildingDefId?}` (refused up front outdoors without a building);
  `go_home` → `enter_building` of the safehouse building (one more try with `allowWindow` when the door answers `no_entrance`), then `goto` the marked spot;
  `approach{target:{kind,key?,x?,y?}}` → the key resolved through `/containers`, `/nearby/doors`, `/nearby/beds` or `/nearby/fixtures` to a square, then
  `navigate/approach {x,y}` with `standoff 1`; `head{direction,distance?,run?}` → `navigate/head {dir,dist}`. `combat{stance}`: `clear_pocket` (`maxEngaged`, `staminaFloor`),
  `lure_to_fence` (the entry of `/fences` the plan named or the nearest one: `{x,y,side,stand: suggestedStand}`; none = a plain-words block), `hold_doorway` (the interior square of
  `doorKey` or the nearest door with one), `peel_retreat` (`dir`, `distance`). A best carried melee weapon goes into the hands first while nothing is within 2.5 tiles.
  `fight_nearest` / `flee` are accepted by the compiler only as aliases (`combat clear_pocket` / `combat peel_retreat`, with a note to the model). The navigator is 3D since the stairs work (bridge `(x, y, z)` A*, `docs/bridge-api.md` "Stairs"): `go_room` / `approach` / `move_to` take a target on another floor of the same building (or its basement), the executor passes the target's `z` in the order's anchor only when it differs from the character's floor, and `other_floor` is no longer produced by the walking steps (it stays the bridge's word for a world-menu target of another floor). `terrain.topologyLines` writes a house of several floors as `本栋可达房间：kitchen（厨房）(1楼)（脚下）、bedroom（卧室）(2楼，走楼梯) 14 步 …` plus a `楼梯：` line from `/topology.stairs`; a one-floor house reads as before.
* **Fuses are events.** The cerebellum's own fuse (`combat.fused`, `fuseReason`) ends the step *at once* with the plan's event: `stamina` → `low_endurance`, a new wound →
  `bleeding`, `too_many:n` → `zombie_2plus`, `retreat_blocked` → `blocked`, `trapped_indoors` → `blocked` (`fuse_trapped`: the retreat circled a room with zombies on it, the body is already fighting clear); the body is already disengaging (the hand is left to the next order). A combat step is not cut by
  `zombie_1` / `zombie_2plus` / `spotted` / `zombie_unaware` (the stance copes with up to `maxEngaged` itself); `peel_retreat` and `go_home` are the answer to zombies and are not cut by them either
  (unless the plan routed the event to a later step on purpose).
* **When the hand goes back.** The cerebellum force-stops any timed action the game is running as soon as it holds a move input, so `/ctl/release` is sent: before every step that
  works through the game's own queue (door, loot, store, bandage, sleep, interact, craft, wait), when a plan is stopped or finishes, when a replacing plan starts with such a step,
  when a combat step ended calm or at its deadline, and at the end of a thinking-gap order that was not replaced. Two body steps in a row never release between them (the second order replaces the first in place), and an order the bridge ended itself needs no release (`BodyLink.held`).
* **The thinking gap and the idle seconds (default-mode action) use the same body, and the 4 Hz script decides what it does** ("V2 stage 4" below). The executor keeps the primitives (a `peel_retreat` of 25 tiles, a `clear_pocket` fight with the best carried weapon in the hands first, a dressing of every wound, equipping the spare, a box opened, a sit, a `head` leg); the choice between them, every ~250 ms, is `reflex()` / `dmn()`. The plan's own while-thinking words (`kite_away`, `shove_or_fight`, `bandage_now`, ...) are what the model and the screen are told; only the three explicit orders of the plan's author — `close_nearest_door`, `climb_escape_window`, `stand_still` — are carried out once, ahead of the script's answers.
* **The picture (`situation.ts`, `terrain.ts`).** `/topology`, `/sectors` and `/fences` are read next to the older lists (an older bridge's 404 drops those lines and falls back to the plain building line):
  `位置拓扑` (building and room, the rooms reachable through open edges and unlocked doors with their zombies, the exits with their real state), `八方向通畅` (open directions best first, zombies, what is shut right beside the character),
  `战术地形` (fences / climbable windows with coordinates, the side the zombies are on and the side to stand on), `周边建筑` (id, bearing, how many unlocked doors can *really* be reached, windows, zombies in and around, and the ledger's mark
  `已搜空` / `全锁` / `自家安全屋`), `地图账本` (counts, clues, the safehouse's supplies). `knownKeys` gains `beds`, `buildings` and `fences`, so `submit_plan` refuses an `enter_building` of an unknown id, a `lure_to_fence` with no fence around, and a made-up door or bed.
* **The map ledger (`map-ledger.ts`, `data/map-ledger.json`).** Per generation (a new life starts empty; the file carries the generation it belongs to): buildings entered (`visits`, one per spell), looted (`lootRuns`), what their boxes still hold (`remaining`),
  `searchedOut` (looted at least once and every box seen empty, or three empty boxes seen) and `allLocked` (an `enter_building` that answered `no_entrance`; a later visit lifts it); high-value clues seen in passing (a car, a garage / tool shed, water, a pharmacy or armoury that is
  not emptied; same kind within four tiles is one entry, at most 40); the safehouse's food / drink / medical / weapon counts, replaced each time the character counts them at home. A look that changes nothing writes nothing.
* **The version card (`changelog.ts`, `public/overlay.*`).** `runtime/changelog.json` (newest release first; plain Chinese, no engine words) is read once when the daemon starts; `broadcast.changelog = {version, date, items, prev?, startedAt}`.
  `/overlay` shows `.cl-card` in the danmaku card's slot (right above the AI card, 760 px, right-aligned): up for the first 25 s after the daemon started and for 20 s of every 15 minutes, never while a danmaku reply is showing;
  `?preview=1&changelog=1` holds it for a screenshot.

### Bleeding outranks fighting, and a walk the body ended is an event (soak-v2-final gens 30-32)

* **"Pull away, then dress everything" is the factory script's rule 1** (`reflex-script/default-script.ts`; the primitive is `dressWounds` in `dag-executor.ts`). With a dressing in the pack (a bandage, a clean rag, or a
  spare garment that can be torn: `snap.hasBandage`) and a hunter - hunting the character or closer than 3.5 tiles, not walled off - within 7.5 tiles, `reflex()` answers `peel_retreat` (the bridge ends a bleeding character's retreat only at 7.5 tiles from every reachable zombie, fallen ones
  included), and only when everything is farther does it answer `bandage`: `/action/bandage` queues a dressing for every bleeding wound it has a bandage for, rags are torn for the rest, up to three rounds
  until nothing bleeds. Hunters that keep up through three retreat rounds (the script counts them from `snap.bodyOrder`) no longer hold the dressing back unless one is within 2.5 tiles; a dressing
  under way is dropped by the primitive when a hunter comes within `BANDAGE_ABORT_RADIUS` (2.4), and the script decides again. The waiting loop keeps asking every tick, so the retreat is never the last thing a bleeding character does.
* **A fight step is held back for it by pre-emption**: the same rule runs as the 4 Hz watch over the running step, so a `combat` step of any stance but `peel_retreat` on a bleeding character with a dressing is pre-empted at the first tick (retreat, dressing; the model is woken with `bleeding` and the words "反射先接管了身体").
* **`body.ts`**: a `peel_retreat` order is never reported as a fuse, except `trapped_indoors`: the bridge's `combat.fused` flag stays set until the next order is configured, so every re-posted
  retreat of a bleeding character used to "fuse" at once (four deferrals in a second) and never got anywhere. `no_progress` (the bridge's stalled-fight fuse) is the fuse kind `stalled`: the step is
  `blocked` with `fuse_no_progress`.
* **Navigation guards reach the plan as events** (`navOutcome`): `bleed_new` (a new bleeding wound or 4 health lost during a walk) -> `bleeding` (the default answer is `bandage_now`), `blocked_by_zombies`
  (two standing zombies within 4 tiles ahead or closing, or one within 2.2) -> `zombie_2plus` / `zombie_1` by the pocket's live count - never a plain `blocked`.

## V2 stage 4: the 4 Hz hot-swappable script layer (`src/reflex-script/`)

The emergency decisions that used to be hard-coded in the executor (the thinking gap's `kite_away` / `shove_or_fight` / `bandage_now` / the `plan_guard` watch, the DMN's drift and tidy rules) are now **one sandboxed script the model rewrites after every death**,
evaluated about every 250 ms. Nothing was kept beside it: there is no second set of rules to conflict with it.

```
60 Hz spine      Bridge 0.7.0 (Java, unchanged): input, kite-and-crush melee, fence kills, 3D stairs A*, bleed / collision hardware fuses
4 Hz script      reflex(snap, mem) / dmn(snap, mem)  → null | one whitelisted action  → ReflexPilot → the same cerebellum orders and timed actions as before
L2 brain         plain text, one call per run; after a death it asks for a better script (own request)
```

* **The contract (`types.ts`).** Pure JS, no imports, two global functions. `reflex(snap, mem)` runs every tick while a plan step runs (as the safety watch) and while the thinking layer has not delivered the next plan; `null` = hands off, an action = pre-empt
  the step (the running action is stopped, the thinking layer is woken with the event the picture shows — `bleeding` / `zombie_2plus` / `zombie_1` / `low_endurance` / `blocked` — and the words 「反射先接管了身体（…）」). A step that already is what the script asked for
  (a dressing under `bandage`, a retreat under `peel_retreat`, a fight step under `equip_spare`) is left alone. `dmn(snap, mem)` runs when nothing is running — the plan ended well, or the model is still thinking — and `reflex` was silent.
  `snap` is a frozen, plain-JSON picture rebuilt every tick from `/state`, `/ctl/state`, `/sectors` and the zombies around: the character (`hp` 0-100, `bleeding` parts, `bleedingRate`, `endurance` 0-1, `panic`, `hasBandage`, `weaponBroken`, `hasSpareWeapon`, `indoors`, `room`, `x y z`, `busy`),
  the intent (`planKind` `combat | navigate | interact | idle | waiting_plan`, `planStance`, `planTarget`, `bodyOrder` `kind/stance`, `fusedReason`, `dmnHint`, `heading`), the threats (`zombies[]` with `id dx dy dist speed down crawling walled dormant targetPlayer`,
  `zombiesReachable`, `standingReachable`, `zombiesAhead`, `nearestAnyDist`, `nearestStandingDist`, `shoveReady`) and the ground (`sectors.N…NW` with `clearDist zombies nearestZombie`, `nearestFence`).
  The only outputs are `combat{stance: clear_pocket|lure_to_fence|hold_doorway|peel_retreat, dir?, maxZombies?, staminaFloor?}`, `navigate{mode: head|go_home|go_room, dir?, dist?, room?, run?}`, `bandage`, `equip_spare`, `dmn_loot`, `dmn_tidy`, `dmn_rest`, `idle` and `null`;
  `reflex` may not return the `dmn_*` ones and `dmn` may not return `combat` / `bandage` / `equip_spare`. Anything else is refused and counted as a fault. The same answer every tick is a continuation (the pilot compares the key-sorted JSON), a different one replaces the running order in place.
* **The sandbox (`sandbox.ts`).** A `node:vm` context over a null-prototype global with code generation from strings and wasm off; nothing of the host is injected (the only extra is a frozen `Math` without `random`); the snapshot goes in as JSON and is deep-frozen inside, the answer and `mem` come out as JSON,
  so no host object ever crosses. A static scan runs first and refuses `require import process eval Function globalThis global fetch Bun Deno Buffer Proxy Reflect constructor __proto__ prototype Date Promise async setTimeout …`, `Math.random`, `while (true)` / `for (;;)` (comments are stripped before the scan);
  every tick runs under `vm`'s 5 ms hard timeout inside a try/catch; `mem` is limited to 4 KB of pure JSON and wiped when it is not (and at every new life and every new version). **The fuse** (`runtime.ts`): three faults in a row (exception, timeout, invalid output), or five within ten seconds, roll the live version back to the last known good one (or the factory `v0`) on the spot.
* **`v0`, the factory script (`default-script.ts`).** What stages 3C / 3E taught on the real game: (1) bleeding with a dressing — hunters within 7.5 tiles → `peel_retreat` (outdoors toward the most open zombie-free sector, indoors leaving the exit to the bridge), farther → `bandage`, never greedy; (2) a broken weapon with a spare →
  `equip_spare` in the gap of distance or while everything is down, `peel_retreat` to make that gap; (3) while navigating, an unwalled group (or a face-to-face zombie) in the 100° cone ahead → turn to the safest sector, or fight one healthy and armed; (4) endurance below 25 % with hunters near → disengage; (5) in the thinking gap, active reachable hunters (walled ones excluded): one or two, healthy and armed → `clear_pocket`, else `peel_retreat`;
  idle time: outdoors one smooth 9–12 tile leg along the most open sector (keeping the heading, never a short step, a leash-walk round the spot when every heading is shut), indoors rest / loot / tidy by need and by the plan's `dmnHint`.
* **The gate (`gate.ts`).** A deterministic 4 Hz simulator (250 ms ticks, plain geometry, walls and doors, zombies that bite after a 0.5 s windup, shoves, dressings and equipping as locks) runs the very same sandbox over two layers: the **public set** — S1 bleeding while navigating, S2 bleeding at 45 % with two zombies just shoved, S3 kiting away from a horde and not walking back into a sleeping pack,
  S4 broken weapon + spare, R1 two walled zombies must not cause a flight, R2 a full-health 1v1 is fought, R3 a smooth outdoor patrol, R4 three zombies in a shut room: no dead loop — and the **held-out set** (the same skills in other geometry): H1 two zombies closing at an angle + light bleeding, H2 low endurance in the open against three,
  H3 walled zombies plus one inside the room, H4 twenty seconds of patrol facing a dead wall. A script is hot-swapped only with the static scan clean, **both sets 100 %**, zero faults in any tick and every tick under 5 ms; `v0` passes 12/12. A public failure is fed back to the model as a replay (what the character did, second by second); a held-out failure is only told as
  「留出回归集未通过：第 N 类泛化失稳（类别名）」 — never a scenario's numbers — so the model must improve the behaviour in general instead of memorising the public eight.
* **Versions on disk (`store.ts`, `${dataDir}/reflex/`).** `active.js` (what the engine loads), `history/v0.js, v1.js, …` (never rewritten), `meta.json` (active / last known good, per-version record: summary, generation, gate result, `activatedAt`, `earlyDeaths`, `status` `active | good | reverted`, plus the last 24 evolution attempts). The first start writes `v0`; a new version
  replaces `active.js` atomically (temp file + rename). **Rollback**: a death within ten minutes of the live version going live (or of the life starting on it) is an *early death*; two in a row, or a sandbox fuse at run time, mark the version `reverted`, put the last known good one back and reload the engine at once. A life that lasts longer clears the count; the factory version is never rolled back.
* **Evolution after a death (`evolver.ts`, fully asynchronous).** `handleDeath` (daemon) counts the death against the live version and then fires `evolveAfterDeath` in the background — the 30-second respawn never waits: the new life starts on `active.js` at once. One evolution at a time (`evolving`; a death that comes while one runs is logged as skipped).
  It is an independent streamed request to the production endpoint (the main brain's history is untouched) carrying the contract, the real cause of death and the last minute of telemetry and actions, and the live script, with the instruction to improve in general and not to write constants for one scenario. The candidate goes through the gate; failures are fed back (at most two retries); 12/12 →
  `history/v{N+1}.js`, `active.js` replaced, `runtime.reload()` so the very next tick runs it, a one-sentence plain-words summary written into `generations.json` (`reflex[]`, shown as `应急反应更新（第 N 代教训）：…`) and into `broadcast.evolution.reflex`; otherwise the draft is thrown away, the live version stays, and the reason is on record.
  `PZ_REFLEX_EVOLVE=false` switches it off. Token use goes into the 24 h ledger like every other call.
* **Control surface.** `GET /control/status` → `reflex: { version, activeSource (builtin | evolved), summary, ticks, overrides, faults, fuses, lastFault, lastAction, evolving, evolveEnabled, revertedVersions, lastEvolution }`. `GET /control/reflex[?full=1][&gate=0]` → the live source (preview, or whole), the version history with each version's gate result,
  the evolution log and the live script run through both gate layers right now. `POST /control/reflex/rollback {reason?}` puts the last known good version back at once (409 `nothing_to_roll_back` on the factory version).

## Control surface (`0.0.0.0:18899`, `Authorization: Bearer <PZ_CONTROL_TOKEN>`)

| route | effect |
|---|---|
| `GET /`, `/app.js`, `/styles.css` | the console page (no token needed to load it; the page asks for the token itself) |
| `GET /overlay`, `GET /standby` (+ `overlay.*`, `standby.*`, `live.*`) | stream pages for OBS browser sources; the files carry no secret, the data they read needs `?token=` (or the console's saved token) |
| `POST /control/obs/scene` | `{"scene":"ai"\|"human"\|"standby"\|<configured name>}` manual scene change (200 / 400 unknown scene / 409 OBS off, not connected or refused for privacy / 502 OBS refused) |
| `POST /control/stream/start` | asks Livehime for its local RTMP relay (`0x68` → `0x69`), writes it into OBS (`rtmp_custom`) and starts the stream; 200 `{ok, server, streaming}`, 409 off/not connected/already streaming, 504 no address within 5 s, 502 OBS refused. The stream key is never echoed |
| `POST /control/stream/stop` | `StopStream` on OBS; 200 `{ok, streaming:false}` (also when nothing was running: `alreadyStopped`), 409 OBS off/not connected, 502 OBS refused |
| `POST /control/livehime/ping` | read-only `0x66` → `0x67` round trip; 200 `{ok, latencyMs, status}`, 504 no pong, 409 link off or not connected. `{"timeoutMs": n}` optional |
| `GET /control/status[?ack=1]` | character, L1 task/guard/ledger state, L2 context use / runs / decisions / compactions, unread alerts, policy, `view`, `radar`, `strategy`, `feed`, `neighborhood`, `broadcast`, `obs`, `livehime`, `reflex` |
| `GET /control/reflex[?full=1][&gate=0]` | the 4 Hz script layer: live source (preview / full), version history with gate results, evolution log, the live script gated now (501 without a surface) |
| `POST /control/reflex/rollback` | `{"reason"?}` puts the last known good script version back at once; 200 `{rolledBack:{from,to,reason}, reflex}`, 409 `nothing_to_roll_back` on the factory version |
| `GET /control/events` | live event stream (`text/event-stream`), auth by header **or** `?token=` (this route only): `hello`, `status`, `policy`, `feed_snapshot`, then `status` every 2 s plus `policy` / `feed` / `alert` as they happen |
| `POST /control/policy` | body = partial policy (or `{"replace":true,"policy":{…}}`); an owner edit: any item, locked or not; 200 `{version, changedKeys}`, 400 `{issues[]}` |
| `POST /control/policy/lock` | `{"field":"scavengeRadius","locked":true}` or `{"locks":{…}}`; fields: `focus scavengeRadius wishlist curfew tvSchedule noSmashGlass` |
| `POST /control/set_safehouse_here` | the building the character stands in becomes the safehouse (radius default 8, `buildingId` kept) and the storage type containing furniture within `radius+2` on that floor is pinned to the first storage route that takes it |
| `GET /control/buildings[?radius=]` | houses around the safehouse merged with the explored-buildings ledger: `status` `unvisited \| cleared \| skipped_danger \| locked_all`, note, zombies inside/around, entrance counts |
| `POST /control/directive` | `{"text": "..."}` → `[DIRECTIVE]` event and a `user` feed line |
| `POST /control/compact_when_safe` | `{"reason"?}` → raises the flag only |
| `POST /control/pause` / `resume` | pause aborts the running task, stops every action and L2 runs; the keyboard is free for the owner |
| `POST /control/safe_logout` | `{"reason"?}` → the game's own exit path, waits for `MainScreenState` |
| `POST /control/shutdown` | clean shutdown |

### The console (`public/`, served at `GET /`)

Zero-build single page (`index.html` + `app.js` ES module + `styles.css`), no token in the source: the token box stores
it in `localStorage`, every request carries `Authorization: Bearer`, the live stream `?token=`, and a 401 fades back to
the token box. Header: name, state pill (`代管中 / 已暂停（手动接管） / 已安全退服`), `游戏第 X 天 HH:MM`, named area, and
the safehouse / pause-resume / safe-logout buttons. Desktop two columns (feed + radar | status + strategy); phones ≤ 740
px reorder to status, feed, strategy, radar with a fixed bottom emergency bar; light/dark follow the system. Status
card: health, satiety and hydration, load bar (amber only past the 75 % line), injuries, current action. Radar: inline
SVG, north up, safehouse at the centre, dashed scavenge circle, zombies (hunters ringed), houses (to do / cleared).
Strategy: every item applies on change, each with its own `未锁，助手可改 / 已锁，仅你可改` toggle and the assistant's
own note when it changed the item. The page text contains none of the engine's internal names (tested).

## Stream pages and OBS scene control

Two zero-build pages for OBS browser sources on a 16:9 canvas, a shift report behind them and an OBS WebSocket v5
client that cuts between three scenes. Everything is read from `GET /control/status` and the `status` events of
`GET /control/events` (field `broadcast`), so the pages follow the game within a second of a state change.

### `/overlay` (transparent, over the game picture)

Two small cards, each in a gap of the game's own 16:9 HUD:

* **Top right capsule** (above the mood icons): `AI 自主代管` / `本人接管中` pill + the whole character name, then
  `游戏第 X 天 HH:MM`, a thin divider and the short area name. Fixed `25rem` box, `max-width: 36%` of the picture, bottom
  edge at 8.5 % of the height; both states draw the identical box. An area name is not said twice (`客厅安全屋` plus room
  `客厅` shows `客厅安全屋`).
* **Bottom right card**: vitals in one line (`生命 饱食 水分 耐力 负重`, one colour; only a load of 85 % or more is amber
  and marked `(接近上限)`), then the goal (`周边搜刮 80 米`) and the zombie sentence, the step strip of the running action
  (idle says `暂时空闲，正在观察周边`), and the newest decision of this session with its real clock time.
* **Owner took over** (`paused`): only the capsule (now `本人接管中`) and one thin line of the five vitals remain.
* **No chat on the overlay** — the game's own chat box is the only one.
* **Danmaku reply card (option B)**: when `submit_plan` carried a `danmaku_reply`, a card floats directly above the
  bottom right card — one flex column anchored at `right: 2.0833%; bottom: 4.4444%` (`.br-stack`, `align-items:
  flex-end`, `gap: 1.2rem` = 18 px at 1920), so the two never overlap whatever height the AI card has. Same width as the AI
  card (`50.6667rem`), dark plate `rgba(9,13,15,.88)`, 1 px `rgba(255,255,255,.18)` border, no accent bar, radius
  `0.6667rem`, padding `0.9rem 1.2rem 1rem`. The viewer's line is `1.1333rem` (17 px; nick `#8cc8ff` bold, the danmaku
  `#d5e0da`, one line, ellipsis); the AI's answer is `1.6667rem` (25 px) bold `#f4f7f5`, line-height `1.38`, two lines at
  most. It has the `hidden` attribute (out of the layout) when there is no reply, when the reply is older than 30 s
  (`broadcast.danmakuReply` is `null` from the server after 30 s, and the page re-checks its own clock every second) and
  while the standby screen is up. All text is set with `textContent`.
* Zombie sentence from one set of numbers: `近距无威胁（已加载区 73 只）` / `室内 0 只，最近屋外 11 米（周边 73 只）` /
  `室内 2 只，最近 5 米（周边 73 只）` / `最近僵尸 11 米（周边 73 只）`. Walled-off zombies do not count as near.
* `html { font-size: clamp(12px, 1.15vw, 15px) }`, everything else in `rem`, so a 1440p or 4K browser source does not
  inflate the cards. Without `?preview=1` the page is fully transparent; `?preview=1` adds a dim backdrop and dashed
  outlines of the game's own HUD zones to check the clearance by eye.
* When the standby screen should be up, the overlay hides everything.
* The 24 h model spend sits in the capsule's second line, printed with `PZ_CURRENCY_SYMBOL` and `PZ_CURRENCY_RATE`.

### `/standby` (opaque 16:9 report)

One big title — `已安全退服，暂停挂机` after a safe logout, `休息中，等待上线` otherwise (menu, loading, bridge gone), or the
death countdown to the next generation — next to the character name, `现实 HH:MM` and `游戏第 X 天 HH:MM`. Cards:
`本班次存活`, `搜空民宅`, `入库物资`, `基地食物储备` (`够吃 X 天`) and the 24 h model spend (input/output/cache read/cache
write). Left: `本班次重点物资`, one row per item with a class tag and `名称 ×数量`. Right: `退服前行动摘要 (现实时间，最新
在前)`, three to five lines, newest first, the first being why the character left. Below, the four evolution blocks of the
cross-generation ledger: `历代纪录（跑通打法）`, `本代死因与瓶颈`, `条件调整`, `下一代的课题`.

### Shift report (`src/shift.ts`)

A shift starts when the character becomes playable and ends at the safe logout (or a drop longer than 3 minutes); a
shorter dropout continues the same shift.

* alive time: real time between start and end (frozen at the logout), plus game days elapsed;
* houses emptied: ledger entries that became `cleared` after the shift began;
* stored items: every item that left the pack or a car into a base box (`unload_to_base`; base box → base box is not new
  stock). Treasure/wishlist hits are the highlight. Identical items stack (`×N`); the card and the list read one number;
* base food: while the character stands in the safehouse the boxes within `radius + 4` are read; edible food is summed in
  calories (a full hunger bar counts as 2000 kcal) and divided by 2000 kcal a day — an estimate, shown as `够吃 X 天`;
* last decision: the newest feed line tagged `decision`;
* leaving: `engine.safeLogout(reason)` records why (`desperate`, owner, assistant) in plain words.

The report is kept in memory; a restart starts empty.

### OBS scene control (`src/obs-controller.ts`)

Bun's own `WebSocket` plus `node:crypto`, no packages. Protocol: subprotocol `obswebsocket.json`; Hello → Identify
(`rpcVersion 1`, scene events subscribed; with a password `authentication = b64(sha256(b64(sha256(password + salt)) +
challenge))`) → Identified → `GetCurrentProgramScene` → `SetCurrentProgramScene`; `CurrentProgramSceneChanged` keeps the
known scene right when somebody clicks in OBS. Connection loss: exponential backoff (1 s doubling to 30 s), the wanted
scene applied as soon as OBS is identified again. A refused request (scene missing) is not repeated for 5 s. OBS off,
unconfigured, a wrong password, a bad URL: one log line, never an exception into the tick, never a wait.

**Hard privacy rule** (`sceneKindFor`): a game scene (`paused ? OBS_SCENE_HUMAN : OBS_SCENE_AI`) is chosen only when the
last health answer arrived (`bridgeReachable`), `inGame === true`, `gameState === "IngameState"`, no safe logout is
under way and the character is not dead (`dead`: from the moment of death until the next character stands in the world —
during the countdown the game itself still reports `IngameState` with `playerDead`); anything else is `OBS_SCENE_STANDBY`. The engine reports changes at once, so the cut happens before the menu
can appear; a 2 s timer re-evaluates as a backstop. The same scene is never requested twice in a row, and a hand switch
to a game scene while the rule says standby is undone. `POST /control/obs/scene` refuses a game scene while the rule
says standby (`409 privacy_blocked`).

### Using it

1. In OBS 28+ enable Tools → WebSocket Server Settings (port 4455, password optional). Put
   `OBS_WS_URL=ws://127.0.0.1:4455` (and `OBS_WS_PASSWORD`) into `runtime/.env`; restart the daemon.
   `GET /control/status` → `obs.connected: true`.
2. `scripts\generate-obs-scene.ps1` writes `runtime/data/obs-scene-collection.json` (git-ignored, holds the token in the
   browser source addresses): scenes `PZ-AI-Live`, `PZ-Human-Live` (game capture + `/overlay`) and `PZ-Standby`
   (`/standby`). Import it with Scene Collection → Import and re-pick the Project Zomboid window in `PZ-Game` once. Use
   `-BaseUrl http://<runtime host>:18899` when OBS runs on another machine.
3. Or add browser sources by hand: `http://<host>:18899/overlay?token=<PZ_CONTROL_TOKEN>` over the game capture and
   `http://<host>:18899/standby?token=…` full screen in the standby scene, size 1920×1080.
4. Test the cut without playing: `POST /control/obs/scene` with `{"scene":"standby"}`.

### Livehime OBS link (`src/livehime-ipc.ts`)

Bilibili Livehime can act as an OBS plugin: it opens a local RTMP relay and tells its plugin where to push. The
channel is one byte-stream named pipe (`PZ_LIVEHIME_PIPE`), a frame being `uint32 frame_size` (4 … 1 MiB), `uint32
msg_type` (`0x65` … `0x6b`) and a Chromium `base::Pickle` body (a 4-byte header plus 4-byte-aligned strings, no magic,
no checksum). `0x68` asks for the relay, `0x69` answers with `{server, key}`, `0x6a` says the live is over, `0x66` →
`0x67` is a side-effect-free ping.

`livehime.exe` requires administrator and creates both the pipe and the role mutex with a NULL security descriptor, so a
medium-integrity process can read that pipe but never write it (`EACCES`). The way in is the role mutex: whoever
*creates* `{245FDFA3-3016-47A6-9814-64DEE01DC36A}` serves the pipe, whoever finds it existing dials in. Started before
Livehime, the daemon wins the mutex, listens on the pipe (Bun's own security descriptor grants `BUILTIN\Administrators`
full access, so the elevated Livehime can connect down to us) and the elevated side becomes the client. Started after
Livehime, the daemon can only dial out, which needs elevation; the status then says `role: "client"` with a
`permission_denied` reason and retries every 5 s instead of spinning. A dropped link is retried after 300 ms, which
covers the ~200 ms window in which Livehime re-creates its listener. `0x67` is always answered with `0x6b`, never with
`0x67` (that would ping-pong forever), and `0x65` with `0x66`.

`createStreamLink` pairs the channel with OBS: `POST /control/stream/start` asks for the address, sets OBS's stream
service to `rtmp_custom` and starts the stream; a `0x6a` whose `{server, key}` is the one we are pushing to stops OBS
at once. `GET /control/status` carries `livehime {enabled, role, connected, streaming, lastError, lastAddrPresent}` —
never the key. Note the two-phase nature of `0x68`: Livehime only opens the public broadcast when an RTMP stream
actually arrives on the relay, and it silently ignores `0x68` while it is streaming or recording on its own.

### Bilibili live danmaku (`src/bilibili-danmaku.ts`)

Off unless `PZ_BILIBILI_ROOM_ID` is set. No dependency beyond `fetch`, `WebSocket` and `node:zlib`.

* **Connect**: `GET x/web-interface/nav` gives `wbi_img.img_url/sub_url` (and, with a login cookie, the real `mid`); the
  mixin key is the first 32 characters of `img_key + sub_key` reordered by the public 64-entry table; `wts` + `w_rid`
  (= md5 of the sorted query + mixin key) sign `getDanmuInfo?id=<room>&type=0`, which answers a `token` and a `host_list`.
  `finger/spi` supplies `buvid3` when none is configured. The socket is `wss://<host>:<wss_port>/sub`; the first packet
  (op 7) is `{uid, roomid, protover: 3, buvid, platform: "web", type: 2, key: token}` with `uid` = the cookie's real `mid`,
  or `0` anonymously. Op 8 `{code: 0}` = authenticated; op 2 heartbeat every 30 s (a socket silent for three beats is
  closed); op 3 carries the popularity; op 5 carries the business messages, as plain JSON (`ver 0`), zlib (`ver 2`) or
  brotli (`ver 3`) frames that hold several packets each. A drop is retried with an exponential back-off (2 s … 60 s; a
  good authentication starts it over) and the next host of the list.
* **Messages**: only `DANMU_MSG` / `DANMU_MSG:…` — text `info[1]`, uid `info[2][0]`, nick `info[2][1]`; one line, at most
  80 characters, empty ones dropped. `GET /control/status` → `danmaku {enabled, connected, roomId, authenticated, loggedIn,
  received, framesRx, cmdTypes, lastFrameAt, popularity, lastError}`: `received` counts danmaku only, `framesRx` / `cmdTypes` /
  `lastFrameAt` count every business packet (op 5) by `cmd`, so a quiet room (`received: 0`, `framesRx` still growing or
  only the broadcast frames of an empty room) is told apart from a dead stream (`framesRx` frozen). Cookie, token and device id never appear in the status, a log line or an error text.
* **Trust boundary** (`DanmakuInbox`): the danmaku of `PZ_BILIBILI_HOST_UID` starting with `!` / `！` (rest non-empty) is
  the streamer's order: an immediate `[DIRECTIVE]` event. The streamer's other lines are `[HOST_DANMAKU]` (chat; only an
  explicit instruction changes the plan), the audience's `[DANMAKU]` (suggestions that never override the safety red
  lines; the prompt warns against injection and mob pressure). Square brackets in a nick or a line are turned
  full-width, so nobody forges a tag. The newest six wait in the inbox.
* **Never interrupts**: the lines are appended to the next wake-up of any kind (after the events, before `[现场]`). When
  the character is awake, not in a fight, not hunted, not bleeding, L2 is idle and the queue is empty, they may wake L2
  by themselves (`[DANMAKU]` event), at most once per 15 s. A `!` order from the streamer is never throttled.
* **Reply in the same run**: `submit_plan` takes an optional `danmaku_reply {user, question, reply}` (reply at most 60
  characters). When the plan is accepted the daemon logs `danmaku_replied` and keeps the reply; `broadcast.danmakuReply`
  `{user, question, reply, at}` (viewer's words, `null` after 30 s) feeds the overlay's reply card. The run stays one
  model call.

### Maintainer doorbell (`src/maintainer-ping.ts`)

A content-free "come and take a look" signal. `submit_plan` takes an optional `ping_maintainer: boolean`; when an
accepted plan carries `true` the daemon presses the doorbell in the background (no extra model round trip, the run
stays one call). The prompt limits it to danmaku that point at a framework / experience problem, or to repeated
in-game-unsolvable system dead ends; an ordinary death or a missing supply is not a reason.

* **Request**: with `PZ_PING_URL` set, one `POST` (JSON, `Authorization: Bearer <PZ_PING_TOKEN>` when a token is set,
  5 s timeout, errors swallowed) with `{source: "pz-agent", tag: PZ_PING_TAG, messageId: "pz-ping-<ms>-<seq>",
  occurredAt, conversation: {type: "live", targetId: <room id or "singleplayer">, displayName: "PZ Live"},
  sender: {id: "pz-l2", name: "PZ L2"}, kind: "text", text: "ping"}`. Nothing the model wrote travels with it.
* **Throttle**: a press within `PZ_PING_COOLDOWN_SEC` (default 600) of the last passed press is skipped.
* **Log**: every press writes `maintainer_ping {sent, outcome: cooldown | no_url | ok | http_error | failed, status?}`;
  the token and the url are never in it. `GET /control/status` → `maintainerPing {enabled, count, lastAt, cooldownSec}`
  (`enabled` = a url is configured; `count` / `lastAt` = presses that passed the cooldown).

## Known limits

* TV: the character is walked next to the set but not placed in front of it; whether the viewing grants its in-game
  benefit when the set is not "facing" the character (`IsoTelevision.isFacing`) is unverified.
* `scavenge_neighborhood` stays on the floor it entered; upper floors, basements and `IsoThumpable` windows are not
  handled. A house with more than 16 exterior openings lists only the first 16.
* The bridge exposes no appliance state: the "no microwave / stove off" rule is enforced as a destination ban and in the
  prompt, not as a burner watcher.
* One character at a time, one local client. Multiplayer is supported by the bridge but the generation cycle (death →
  new world) only runs in single player.
* `/control/events` holds its clients in memory: a browser source that reconnects a lot is fine, a page left open for
  weeks is not tested.
