package pzagent.action;

import pzagent.game.Lua;
import pzagent.json.Json;
import se.krka.kahlua.vm.KahluaTable;
import zombie.characters.CharacterTimedActions.BaseAction;
import zombie.characters.IsoPlayer;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/** Thin wrapper over the game's Lua ISTimedActionQueue (main thread only). */
public final class TimedActions {
    private TimedActions() { }

    /** Adds the action and reports whether the queue actually accepted it (isValid-style rejections drop it silently). */
    public static boolean enqueue(KahluaTable action) {
        Lua.call("ISTimedActionQueue", "add", action);
        return Lua.truthy(Lua.call("ISTimedActionQueue", "hasAction", action));
    }

    public static boolean isQueued(KahluaTable action) {
        return Lua.truthy(Lua.call("ISTimedActionQueue", "hasAction", action));
    }

    public static void clear(IsoPlayer player) {
        Lua.call("ISTimedActionQueue", "clear", player);
    }

    public static KahluaTable newAction(String actionClass, Object... constructorArgs) {
        return (KahluaTable) Lua.method(actionClass, "new", constructorArgs);
    }

    public static List<Map<String, Object>> describeQueue(IsoPlayer player) {
        KahluaTable queue = (KahluaTable) Lua.call("ISTimedActionQueue", "getTimedActionQueue", player);
        List<Map<String, Object>> described = new ArrayList<>();
        if (!(queue.rawget("queue") instanceof KahluaTable list)) {
            return described;
        }
        for (int i = 1; i <= list.len(); i++) {
            if (list.rawget(i) instanceof KahluaTable action) {
                described.add(describe(i, action));
            }
        }
        return described;
    }

    private static Map<String, Object> describe(int position, KahluaTable action) {
        Map<String, Object> json = Json.obj("position", position, "type", String.valueOf(action.rawget("Type")));
        if (action.rawget("action") instanceof BaseAction base) {
            json.put("started", base.isStarted());
            json.put("progress", Math.round(base.getJobDelta() * 100.0) / 100.0);
            json.put("maxTime", base.maxTime);
        } else {
            json.put("started", false);
        }
        return json;
    }

    public static String signature(IsoPlayer player) {
        StringBuilder sb = new StringBuilder();
        for (Map<String, Object> entry : describeQueue(player)) {
            sb.append(entry.get("type")).append(entry.get("started")).append(';');
        }
        return sb.toString();
    }
}
