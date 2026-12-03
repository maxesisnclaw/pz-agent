package pzagent.cerebellum;

import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * An immutable order from L2: what to do ({@code kind}/{@code stance}/navigation verb), where ({@code anchor}), how
 * ({@code params}) and for how long the order stays alive without being renewed ({@code ttlMs}). The HTTP thread builds
 * it and hands it over through an AtomicReference; the 60 Hz brain adopts it on the next frame.
 */
public final class Intent {
    public static final String COMBAT = "combat";
    public static final String NAVIGATE = "navigate";
    public static final String IDLE = "idle";

    public static final String CLEAR_POCKET = "clear_pocket";
    public static final String LURE_TO_FENCE = "lure_to_fence";
    public static final String HOLD_DOORWAY = "hold_doorway";
    public static final String PEEL_RETREAT = "peel_retreat";

    public static final String ENTER_BUILDING = "enter_building";
    public static final String GO_ROOM = "go_room";
    public static final String APPROACH = "approach";
    public static final String HEAD = "head";
    public static final String GOTO = "goto";

    private static final long DEFAULT_COMBAT_TTL_MS = 400;
    private static final long DEFAULT_NAV_TTL_MS = 8000;
    private static final long MAX_TTL_MS = 600_000;

    public final long seq;
    public final String kind;
    /** Combat stance, or the navigation verb for kind=navigate. */
    public final String stance;
    public final Map<String, Object> anchor;
    public final Map<String, Object> params;
    public final long ttlMs;

    private Intent(long seq, String kind, String stance, Map<String, Object> anchor, Map<String, Object> params, long ttlMs) {
        this.seq = seq;
        this.kind = kind;
        this.stance = stance;
        this.anchor = anchor;
        this.params = params;
        this.ttlMs = ttlMs;
    }

    static Intent parse(Request request, long seq) {
        String kind = request.requireString("kind");
        // "mode" is accepted for "stance" and a top-level "room" for anchor.roomName (the short form of a go_room order)
        String stance = request.string("stance", request.string("mode", ""));
        switch (kind) {
            case COMBAT -> {
                if (stance.isEmpty()) {
                    stance = CLEAR_POCKET;
                }
                if (!stance.equals(CLEAR_POCKET) && !stance.equals(LURE_TO_FENCE) && !stance.equals(HOLD_DOORWAY)
                        && !stance.equals(PEEL_RETREAT)) {
                    throw ApiException.badRequest("unknown combat stance '" + stance
                            + "' (clear_pocket, lure_to_fence, hold_doorway, peel_retreat)");
                }
            }
            case NAVIGATE -> {
                if (!stance.equals(ENTER_BUILDING) && !stance.equals(GO_ROOM) && !stance.equals(APPROACH)
                        && !stance.equals(HEAD) && !stance.equals(GOTO)) {
                    throw ApiException.badRequest("navigate needs stance enter_building, go_room, approach, head or goto");
                }
            }
            case IDLE -> stance = "";
            default -> throw ApiException.badRequest("'kind' must be combat, navigate or idle");
        }
        Map<String, Object> anchor = request.has("anchor") ? request.requireObject("anchor") : Map.of();
        if (request.has("room") && !anchor.containsKey("roomName")) {
            Map<String, Object> merged = new LinkedHashMap<>(anchor);
            merged.put("roomName", request.string("room", ""));
            anchor = merged;
        }
        Map<String, Object> params = request.has("params") ? request.requireObject("params") : Map.of();
        long fallback = kind.equals(NAVIGATE) ? DEFAULT_NAV_TTL_MS : DEFAULT_COMBAT_TTL_MS;
        long ttl = (long) Math.max(100, Math.min(MAX_TTL_MS, request.number("ttlMs", fallback)));
        return new Intent(seq, kind, stance, anchor, params, ttl);
    }

    static Intent inlineCombat(String stance, Map<String, Object> params) {
        return new Intent(0L, COMBAT, stance, Map.of(), params == null ? Map.of() : params, DEFAULT_COMBAT_TTL_MS);
    }

    /** Same order, ignoring seq and ttl: a renewal only extends the lease and keeps the running state machine. */
    boolean sameShape(Intent other) {
        return other != null && kind.equals(other.kind) && stance.equals(other.stance)
                && anchor.equals(other.anchor) && params.equals(other.params);
    }

    Map<String, Object> toJson() {
        Map<String, Object> json = new LinkedHashMap<>();
        json.put("seq", seq);
        json.put("kind", kind);
        json.put("stance", stance);
        json.put("anchor", anchor);
        json.put("params", params);
        json.put("ttlMs", ttlMs);
        return json;
    }

    @Override
    public String toString() {
        return Json.stringify(toJson());
    }

    // ---- typed accessors over anchor / params (read at adoption time, never on the hot path) ----

    static double num(Map<String, Object> map, String key, double fallback) {
        Object value = map.get(key);
        if (value instanceof Number number) {
            return number.doubleValue();
        }
        if (value instanceof String text) {
            try {
                return Double.parseDouble(text.trim());
            } catch (NumberFormatException ignored) {
                return fallback;
            }
        }
        return fallback;
    }

    static boolean flag(Map<String, Object> map, String key, boolean fallback) {
        Object value = map.get(key);
        return value instanceof Boolean b ? b : fallback;
    }

    static String text(Map<String, Object> map, String key, String fallback) {
        Object value = map.get(key);
        return value == null ? fallback : String.valueOf(value);
    }

    static boolean has(Map<String, Object> map, String key) {
        return map.get(key) != null;
    }
}
