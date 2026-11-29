package pzagent.game;

import se.krka.kahlua.vm.KahluaTable;
import zombie.Lua.LuaManager;

/** Calls into the game's own Lua (timed actions, luautils) from the main thread, exactly like UI code would. */
public final class Lua {
    private Lua() { }

    public static final class LuaCallException extends RuntimeException {
        private static final long serialVersionUID = 1L;

        public LuaCallException(String message) {
            super(message);
        }
    }

    public static KahluaTable table(String globalName) {
        Object value = LuaManager.env.rawget(globalName);
        if (!(value instanceof KahluaTable table)) {
            throw new LuaCallException("Lua global table not found: " + globalName);
        }
        return table;
    }

    /** table.function(args...) */
    public static Object call(String tableName, String function, Object... args) {
        return invoke(tableName + "." + function, table(tableName).rawget(function), args);
    }

    /** A Lua global function (getWorld, createWorld, setSpawnRegion, forceChangeState, …). */
    public static Object global(String function, Object... args) {
        return invoke(function, LuaManager.env.rawget(function), args);
    }

    /** table:function(args...) — the table itself is passed as the first argument. */
    public static Object method(String tableName, String function, Object... args) {
        KahluaTable table = table(tableName);
        Object[] withSelf = new Object[args.length + 1];
        withSelf[0] = table;
        System.arraycopy(args, 0, withSelf, 1, args.length);
        return invoke(tableName + ":" + function, table.rawget(function), withSelf);
    }

    public static boolean truthy(Object luaValue) {
        return luaValue != null && !Boolean.FALSE.equals(luaValue);
    }

    private static Object invoke(String label, Object function, Object[] args) {
        if (function == null) {
            throw new LuaCallException("Lua function not found: " + label);
        }
        Object[] converted = new Object[args.length];
        for (int i = 0; i < args.length; i++) {
            converted[i] = toLuaValue(args[i]);
        }
        Object[] result = LuaManager.thread.pcall(function, converted);
        if (result == null || result.length == 0 || !Boolean.TRUE.equals(result[0])) {
            String reason = result != null && result.length > 1 ? String.valueOf(result[1]) : "no result";
            throw new LuaCallException(label + " failed: " + reason);
        }
        return result.length > 1 ? result[1] : null;
    }

    private static Object toLuaValue(Object value) {
        if (value instanceof Number number && !(value instanceof Double)) {
            return number.doubleValue();
        }
        return value;
    }
}
