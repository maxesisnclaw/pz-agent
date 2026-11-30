package pzagent.action;

import pzagent.game.Lua;
import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.world.Inventories;
import se.krka.kahlua.vm.KahluaTable;
import se.krka.kahlua.vm.KahluaTableIterator;
import zombie.characters.IsoPlayer;
import zombie.ui.SpeedControls;
import zombie.ui.UIManager;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Generic native interaction: lists what the game's own right-click menu offers for one item or one square and presses
 * one entry of it. Everything runs in a single main-thread job per request, through the helper in {@link InteractLua}.
 *
 * <p>UI stays bound to the operation: {@code invoke} hands back a {@code uiToken} naming the windows THAT click opened, and
 * {@code close_ui} closes those and nothing else.
 */
public final class GenericInteract {
    private static final int DEFAULT_DEPTH = 3;
    private static final int MAX_DEPTH = 6;
    /** The one local player of a single-player client (IsoPlayer.getPlayerNum is deprecated). */
    static final double LOCAL_PLAYER = 0;

    private GenericInteract() { }

    private record Target(String kind, Object first, double second, double third, Map<String, Object> echo) { }

    /** Main thread. Body: {@code {target, maxDepth?, includeUnavailable?}}. */
    public static Map<String, Object> options(IsoPlayer player, Request request) {
        long started = System.nanoTime();
        Target target = parseTarget(player, request);
        guardRunning();
        int depth = (int) Math.max(1, Math.min(MAX_DEPTH, request.number("maxDepth", DEFAULT_DEPTH)));
        boolean includeUnavailable = request.flag("includeUnavailable", true);
        KahluaTable raw = callOptions(player, target, depth, includeUnavailable);
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("ms", Math.round((System.nanoTime() - started) / 10_000.0) / 100.0);
        result.put("floorZ", floorZ(player));
        result.put("digest", digestOf(raw));
        result.put("count", count(raw.rawget("options")));
        result.put("options", nodes(raw.rawget("options")));
        return result;
    }

    /** Main thread. Body: {@code {target, path:[…], expectFn, digest?}}. */
    public static Map<String, Object> invoke(IsoPlayer player, Request request) {
        long started = System.nanoTime();
        Target target = parseTarget(player, request);
        List<Integer> path = request.requireIntList("path");
        String expectFn = request.string("expectFn", "");
        guardRunning();
        String digest = request.string("digest", "");
        if (!digest.isEmpty()) {
            String now = digestOf(callOptions(player, target, MAX_DEPTH, true));
            if (!now.equals(digest)) {
                throw new ApiException(409, "option_changed", "the menu is not the one that was listed (digest changed)",
                        Json.obj("digest", now));
            }
        }
        StringBuilder pathText = new StringBuilder();
        for (int index : path) {
            pathText.append(pathText.length() == 0 ? "" : ",").append(index);
        }
        InteractLua.ensureLoaded();
        Feed feed = Feed.parse(player, request);
        Object raw = call("invoke", LOCAL_PLAYER, target.kind(), target.first(), target.second(), target.third(),
                pathText.toString(), expectFn, feed.confirm(), feed.inputText(), feed.placeX(), feed.placeY(),
                feed.placeZ(), feed.ovenToggle(), feed.ovenWant(), feed.ovenTemp(), feed.ovenTimer());
        if (!(raw instanceof KahluaTable table)) {
            throw new ApiException(500, "lua_error", "PZA.invoke returned nothing");
        }
        if (!Boolean.TRUE.equals(table.rawget("ok"))) {
            throw failure(table);
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("accepted", Boolean.TRUE.equals(table.rawget("accepted")));
        result.put("fn", table.rawget("fn"));
        result.put("label", table.rawget("label"));
        result.put("class", table.rawget("class"));
        result.put("queue", plainList(table.rawget("queue")));
        result.put("instant", Boolean.TRUE.equals(table.rawget("instant")));
        result.put("uiToken", table.rawget("uiToken"));
        result.put("openedUi", plainList(table.rawget("openedUi")));
        result.put("fed", plainList(table.rawget("fed")));
        result.put("ovenFeedPending", Boolean.TRUE.equals(table.rawget("ovenFeedPending")));
        result.put("ms", Math.round((System.nanoTime() - started) / 10_000.0) / 100.0);
        return result;
    }

    /**
     * What the caller hands the click when the entry stops at the mouse or the keyboard (0.6.1). Nothing here is applied
     * unless the clicked entry really asks for it: a feed for a plain entry is ignored.
     */
    private record Feed(boolean confirm, String inputText, Double placeX, Double placeY, Double placeZ,
                        Boolean ovenToggle, String ovenWant, Double ovenTemp, Double ovenTimer) {
        private static final int MAX_INPUT_CHARS = 120;

        static Feed parse(IsoPlayer player, Request request) {
            boolean confirm = request.flag("confirm", false);
            String inputText = null;
            if (request.has("inputText")) {
                inputText = request.string("inputText", "");
                if (inputText.length() > MAX_INPUT_CHARS) {
                    throw ApiException.badRequest("'inputText' is at most " + MAX_INPUT_CHARS + " characters");
                }
            }
            Double placeX = null;
            Double placeY = null;
            Double placeZ = null;
            if (request.has("placeAt")) {
                Map<String, Object> at = request.requireObject("placeAt");
                if (!(at.get("x") instanceof Number x) || !(at.get("y") instanceof Number y)) {
                    throw ApiException.badRequest("placeAt.x and placeAt.y must be numbers");
                }
                int z = at.get("z") instanceof Number number ? number.intValue() : floorZ(player);
                placeX = Math.floor(x.doubleValue());
                placeY = Math.floor(y.doubleValue());
                placeZ = (double) z;
            }
            Boolean ovenToggle = null;
            String ovenWant = null;
            Double ovenTemp = null;
            Double ovenTimer = null;
            if (request.has("oven")) {
                Map<String, Object> oven = request.requireObject("oven");
                if (oven.get("toggle") instanceof Boolean toggle) {
                    ovenToggle = toggle;
                } else if (oven.get("toggle") != null) {
                    throw ApiException.badRequest("oven.toggle must be true or false");
                }
                if (oven.get("want") != null) {
                    ovenWant = String.valueOf(oven.get("want")).toLowerCase();
                    if (!"on".equals(ovenWant) && !"off".equals(ovenWant)) {
                        throw ApiException.badRequest("oven.want must be \"on\" or \"off\"");
                    }
                }
                if (oven.get("temp") instanceof Number temp) {
                    if (temp.doubleValue() < 0 || temp.doubleValue() > 300) {
                        throw ApiException.badRequest("oven.temp must be between 0 and 300");
                    }
                    ovenTemp = temp.doubleValue();
                }
                if (oven.get("timer") instanceof Number timer) {
                    if (timer.doubleValue() < 0 || timer.doubleValue() > 120) {
                        throw ApiException.badRequest("oven.timer is minutes, 0 to 120");
                    }
                    ovenTimer = timer.doubleValue();
                }
            }
            return new Feed(confirm, inputText, placeX, placeY, placeZ, ovenToggle, ovenWant, ovenTemp, ovenTimer);
        }
    }

    /** Main thread. Body: {@code {token}}. How the operation behind a token stands: queued actions left, windows, what the feed did. */
    public static Map<String, Object> uiStatus(Request request) {
        String token = request.requireString("token");
        InteractLua.ensureLoaded();
        Object raw = call("status", token);
        if (!(raw instanceof KahluaTable table)) {
            throw new ApiException(500, "lua_error", "PZA.status returned nothing");
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("token", token);
        result.put("found", Boolean.TRUE.equals(table.rawget("found")));
        if (Boolean.TRUE.equals(table.rawget("found"))) {
            result.put("pending", table.rawget("pending"));
            result.put("windows", plainList(table.rawget("windows")));
            result.put("feed", plain(table.rawget("feed")));
        }
        return result;
    }

    /** Main thread. Body: {@code {token}}. Idempotent: an unknown or already closed token closes nothing. */
    public static Map<String, Object> closeUi(Request request) {
        String token = request.requireString("token");
        InteractLua.ensureLoaded();
        Object raw = call("closeUi", token);
        if (!(raw instanceof KahluaTable table)) {
            throw new ApiException(500, "lua_error", "PZA.closeUi returned nothing");
        }
        return Json.obj("token", token, "found", Boolean.TRUE.equals(table.rawget("found")),
                "closed", plainList(table.rawget("closed")));
    }

    // ---- plumbing -------------------------------------------------------------------------------------------------

    private static KahluaTable callOptions(IsoPlayer player, Target target, int depth, boolean includeUnavailable) {
        InteractLua.ensureLoaded();
        Object raw = call("options", LOCAL_PLAYER, target.kind(), target.first(), target.second(),
                target.third(), (double) depth, includeUnavailable);
        if (!(raw instanceof KahluaTable table)) {
            throw new ApiException(500, "lua_error", "PZA.options returned nothing");
        }
        if (!Boolean.TRUE.equals(table.rawget("ok"))) {
            throw failure(table);
        }
        return table;
    }

    private static Object call(String function, Object... args) {
        try {
            return Lua.call("PZA", function, args);
        } catch (Lua.LuaCallException e) {
            throw new ApiException(500, "lua_error", e.getMessage());
        }
    }

    private static void guardRunning() {
        SpeedControls speed = UIManager.getSpeedControls();
        if (speed != null && speed.getCurrentGameSpeed() == 0) {
            throw ApiException.conflict("game_paused", "the game is paused: the context menus are not built while it is");
        }
    }

    private static int floorZ(IsoPlayer player) {
        return (int) Math.floor(player.getZ());
    }

    private static Target parseTarget(IsoPlayer player, Request request) {
        Map<String, Object> target = request.requireObject("target");
        Object kind = target.get("kind");
        if ("item".equals(kind)) {
            if (!(target.get("itemId") instanceof Number id)) {
                throw ApiException.badRequest("target.itemId must be a number");
            }
            Inventories.Located located = Inventories.find(player, id.intValue());
            Object first = located != null ? located.item() : (Object) Double.valueOf(id.doubleValue());
            return new Target("item", first, 0, 0, Json.obj("kind", "item", "itemId", id));
        }
        if ("world".equals(kind)) {
            if (!(target.get("x") instanceof Number x) || !(target.get("y") instanceof Number y)) {
                throw ApiException.badRequest("target.x and target.y must be numbers");
            }
            int floor = floorZ(player);
            int z = target.get("z") instanceof Number number ? number.intValue() : floor;
            if (z != floor) {
                throw new ApiException(409, "other_floor", "the menu is built for the floor the character stands on",
                        Json.obj("floorZ", floor, "requestedZ", z));
            }
            return new Target("world", Double.valueOf(Math.floor(x.doubleValue())), Math.floor(y.doubleValue()), z,
                    Json.obj("kind", "world", "x", x, "y", y, "z", z));
        }
        throw ApiException.badRequest("target.kind must be \"item\" or \"world\"");
    }

    private static ApiException failure(KahluaTable table) {
        String code = String.valueOf(table.rawget("err"));
        Map<String, Object> detail = new LinkedHashMap<>();
        KahluaTableIterator it = table.iterator();
        while (it.advance()) {
            String key = String.valueOf(it.getKey());
            if (!"ok".equals(key) && !"err".equals(key) && !"message".equals(key)) {
                detail.put(key, plain(it.getValue()));
            }
        }
        String message = table.rawget("message") != null ? String.valueOf(table.rawget("message")) : code;
        int status = switch (code) {
            case "target_not_found" -> 404;
            case "lua_error" -> 500;
            default -> 409;
        };
        if ("unsupported_interactive_input".equals(code)) {
            message = "this entry waits for the mouse or the keyboard (a placement cursor, a text box or a confirm dialog) and nothing was fed to it: pass placeAt / inputText / confirm";
        }
        return new ApiException(status, code, message, detail);
    }

    private static String digestOf(KahluaTable raw) {
        Object sig = raw.rawget("sig");
        return Integer.toHexString((sig == null ? "" : sig.toString()).hashCode());
    }

    private static int count(Object list) {
        if (!(list instanceof KahluaTable table)) {
            return 0;
        }
        int total = 0;
        for (int i = 1; i <= table.len(); i++) {
            total++;
            if (table.rawget(i) instanceof KahluaTable node) {
                total += count(node.rawget("children"));
            }
        }
        return total;
    }

    private static List<Object> nodes(Object list) {
        List<Object> out = new ArrayList<>();
        if (!(list instanceof KahluaTable table)) {
            return out;
        }
        for (int i = 1; i <= table.len(); i++) {
            if (!(table.rawget(i) instanceof KahluaTable node)) {
                continue;
            }
            Map<String, Object> json = new LinkedHashMap<>();
            json.put("path", plainList(node.rawget("path")));
            json.put("label", node.rawget("label"));
            json.put("fn", node.rawget("fn"));
            json.put("class", node.rawget("class"));
            json.put("needs", node.rawget("needs"));
            json.put("available", Boolean.TRUE.equals(node.rawget("available")));
            json.put("reason", node.rawget("reason"));
            if (Boolean.TRUE.equals(node.rawget("truncated"))) {
                json.put("truncated", true);
            }
            json.put("children", nodes(node.rawget("children")));
            out.add(json);
        }
        return out;
    }

    /** A Lua value as plain JSON data (tables with only 1..n keys are arrays, others objects). */
    static Object plain(Object value) {
        if (value instanceof KahluaTable table) {
            int length = table.len();
            int entries = 0;
            boolean onlyIndexes = true;
            KahluaTableIterator it = table.iterator();
            while (it.advance()) {
                entries++;
                onlyIndexes &= it.getKey() instanceof Double;
            }
            if (onlyIndexes && entries == length) {
                return plainList(table);
            }
            Map<String, Object> map = new LinkedHashMap<>();
            it = table.iterator();
            while (it.advance()) {
                map.put(String.valueOf(it.getKey()), plain(it.getValue()));
            }
            return map;
        }
        if (value == null || value instanceof String || value instanceof Boolean || value instanceof Number) {
            return value;
        }
        return String.valueOf(value);
    }

    static List<Object> plainList(Object value) {
        List<Object> out = new ArrayList<>();
        if (value instanceof KahluaTable table) {
            for (int i = 1; i <= table.len(); i++) {
                out.add(plain(table.rawget(i)));
            }
        }
        return out;
    }
}
