package pzagent.action;

import pzagent.game.Lua;
import pzagent.json.Json;
import se.krka.kahlua.vm.KahluaTable;
import zombie.Lua.LuaManager;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * The engine's own verdict on every timed action of the local player (bridge 0.6.2), for the one question the runtime
 * could never answer from an empty action queue: did the game DO it, or did it silently drop it?
 *
 * <p>B42.22.2 lifecycle, read from `ISTimedActionQueue.lua` / `ISBaseTimedAction.lua`: `ISTimedActionQueue.add(action)`
 * (or `addAfter`) puts the action in the queue unless it drops it at the door (`ignoreAction`, asleep, dragging a corpse);
 * the first action `begin()`s at once, the next ones when `onCompleted` runs; the Java side then calls `action:perform()`
 * when the work is done, or `action:stop()` when it is interrupted — and `stop()` is also what runs when the engine finds
 * `isValid()` false mid-way (the silent kick-out). `stop()` resets the queue, which `forceCancel()`s every action that had
 * not started yet; a stalled action is removed by `onCompleted` without either.
 *
 * <p>So the tracker, a small Lua chunk compiled on the main thread and living only in the running game's Lua state
 * (nothing is written to the install, same as {@link InteractLua}): wraps `ISTimedActionQueue.add` / `addAfter` and, for an
 * action of the local player, hands it a monotonic `actionSeq` and wraps ITS `perform` (completed), `stop` (invalid when
 * `isValid()` is false, else cancelled) and `forceCancel` (cancelled) — idempotent, the first verdict wins. An action that
 * left the queue with none of them (a stall) is found by a sweep when the state is read and ends `cancelled`. The last 32
 * verdicts live in a ring; the pending table only holds actions still in the queue.
 */
public final class ActionTracker {
    static final int VERSION = 1;
    /** How many of the engine's last verdicts GET /state carries. */
    private static final int REPORT_LIMIT = 10;
    /** The Lua state this tracker could not be compiled into (reported once, not retried every tick). */
    private static Object brokenFor;

    private ActionTracker() { }

    /** Main thread, every tick: installs the tracker into the game's Lua state once, and again after that state is rebuilt. */
    public static void ensureInstalled() {
        if (LuaManager.env == null) {
            return;
        }
        Object queue = LuaManager.env.rawget("ISTimedActionQueue");
        if (!(queue instanceof KahluaTable) || queue == brokenFor) {
            return;
        }
        Object existing = LuaManager.env.rawget("PZAT");
        boolean loaded = existing instanceof KahluaTable table && Double.valueOf(VERSION).equals(table.rawget("version"));
        if (loaded && ((KahluaTable) existing).rawget("queueClass") == queue) {
            return;
        }
        try {
            if (!loaded) {
                load();
            }
            Lua.call("PZAT", "install");
        } catch (RuntimeException e) {
            brokenFor = queue;
            System.err.println("[pz-agent] action tracker not installed: " + e);
        }
    }

    /** Main thread. `{actionSeq, recentActions}`, or null when the tracker is not in the game (the runtime then trusts the queue as before). */
    public static Map<String, Object> report() {
        Object existing = LuaManager.env == null ? null : LuaManager.env.rawget("PZAT");
        if (!(existing instanceof KahluaTable table) || !Double.valueOf(VERSION).equals(table.rawget("version"))
                || table.rawget("queueClass") == null) {
            return null;
        }
        Object raw;
        try {
            raw = Lua.call("PZAT", "snapshot", (double) REPORT_LIMIT);
        } catch (RuntimeException e) {
            return null;
        }
        if (!(raw instanceof KahluaTable snapshot)) {
            return null;
        }
        List<Map<String, Object>> recent = new ArrayList<>();
        if (snapshot.rawget("recent") instanceof KahluaTable list) {
            for (int i = 1; i <= list.len(); i++) {
                if (list.rawget(i) instanceof KahluaTable entry) {
                    recent.add(Json.obj(
                            "seq", number(entry.rawget("seq")),
                            "type", String.valueOf(entry.rawget("type")),
                            "outcome", String.valueOf(entry.rawget("outcome")),
                            "tick", number(entry.rawget("tick"))));
                }
            }
        }
        return Json.obj("actionSeq", number(snapshot.rawget("seq")), "recentActions", recent);
    }

    private static long number(Object value) {
        return value instanceof Number n ? n.longValue() : 0L;
    }

    private static void load() {
        Object[] loaded = LuaManager.thread.pcall(LuaManager.env.rawget("loadstring"), new Object[] {SOURCE});
        if (loaded == null || loaded.length < 2 || loaded[1] == null) {
            String reason = loaded != null && loaded.length > 2 ? String.valueOf(loaded[2]) : "loadstring failed";
            throw new Lua.LuaCallException("PZAT tracker does not compile: " + reason);
        }
        Object[] ran = LuaManager.thread.pcall(loaded[1], new Object[0]);
        if (ran == null || ran.length == 0 || !Boolean.TRUE.equals(ran[0])) {
            String reason = ran != null && ran.length > 1 ? String.valueOf(ran[1]) : "no result";
            throw new Lua.LuaCallException("PZAT tracker failed to initialise: " + reason);
        }
    }

    /** Pure ASCII on purpose: the game's `loadstring` mangles anything else. */
    private static final String SOURCE = """
PZAT = PZAT or {}
local T = PZAT
T.version = 1
T.seq = T.seq or 0
T.tick = T.tick or 0
T.ring = T.ring or {}
T.pending = T.pending or {}
T.RING_MAX = 32

local function typeOf(a)
  return tostring(a.Type or a.Name or "?")
end

-- the one place a verdict is written: the first one wins, a finished action is never rewritten
function T.record(a, outcome)
  local seq = a.__pzatSeq
  if seq == nil or a.__pzatDone then return end
  a.__pzatDone = true
  T.pending[seq] = nil
  local ring = T.ring
  ring[#ring + 1] = { seq = seq, type = typeOf(a), outcome = outcome, tick = T.tick }
  if #ring > T.RING_MAX then table.remove(ring, 1) end
end

-- stop(): the engine ends an action it finds invalid with the same call an interruption uses
function T.stopOutcome(a)
  local ok, valid = pcall(a.isValid, a)
  if ok and not valid then return "invalid" end
  return "cancelled"
end

local function wrap(a, name, outcomeOf)
  local f = a[name]
  if type(f) ~= "function" then return end
  a[name] = function(self, ...)
    T.record(self, outcomeOf(self))
    local r1, r2, r3 = f(self, ...)
    return r1, r2, r3
  end
end

function T.watch(a)
  if a.__pzatSeq ~= nil then return false end
  T.seq = T.seq + 1
  a.__pzatSeq = T.seq
  T.pending[T.seq] = a
  wrap(a, "perform", function() return "completed" end)
  wrap(a, "stop", T.stopOutcome)
  wrap(a, "forceCancel", function() return "cancelled" end)
  return true
end

-- the queue dropped it at the door (asleep, dragging a corpse, ignoreAction): it was never queued, so it has no number
function T.settle(a)
  local ok, queued = pcall(ISTimedActionQueue.hasAction, a)
  if ok and not queued then
    local seq = a.__pzatSeq
    T.pending[seq] = nil
    a.__pzatSeq = nil
    a.__pzatDone = nil
    if T.seq == seq then T.seq = seq - 1 end
  end
end

function T.isMine(a)
  if type(a) ~= "table" then return false end
  local ok, p = pcall(getSpecificPlayer, 0)
  return ok and p ~= nil and a.character == p
end

function T.install()
  local Q = ISTimedActionQueue
  if type(Q) ~= "table" or type(Q.add) ~= "function" or type(Q.addAfter) ~= "function" then return false end
  local origAdd = Q.add
  Q.add = function(action, ...)
    local mine = T.isMine(action) and T.watch(action)
    local r = origAdd(action, ...)
    if mine then T.settle(action) end
    return r
  end
  local origAfter = Q.addAfter
  Q.addAfter = function(previous, action, ...)
    local mine = T.isMine(action) and T.watch(action)
    local q, a = origAfter(previous, action, ...)
    if mine then T.settle(action) end
    return q, a
  end
  if not T.tickHooked then
    T.tickHooked = true
    Events.OnTick.Add(function() PZAT.tick = PZAT.tick + 1 end)
  end
  T.queueClass = Q
  return true
end

-- an action that left the queue with neither perform nor stop nor forceCancel (a stall) ends cancelled
function T.sweep()
  local gone = {}
  for _, a in pairs(T.pending) do
    local ok, queued = pcall(ISTimedActionQueue.hasAction, a)
    if ok and not queued then gone[#gone + 1] = a end
  end
  for i = 1, #gone do T.record(gone[i], "cancelled") end
end

function T.snapshot(limit)
  T.sweep()
  local recent = {}
  local ring = T.ring
  local from = #ring - limit + 1
  if from < 1 then from = 1 end
  for i = from, #ring do recent[#recent + 1] = ring[i] end
  return { seq = T.seq, recent = recent }
end
""";
}
