package pzagent.action;

import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import se.krka.kahlua.vm.KahluaTable;
import zombie.Lua.LuaManager;
import zombie.core.Core;
import zombie.ui.SpeedControls;
import zombie.ui.UIElement;
import zombie.ui.UIElementInterface;
import zombie.ui.UIManager;

import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Generic UI plane over {@code UIManager.getUI()}: observes every visible top-level window (title, text,
 * buttons, pause/speed state) and executes generic UI actions ({@code click_button}, {@code close}, {@code set_speed})
 * without hardcoding any specific modal or dialog.
 */
public final class UiWindows {
    public static final String SURVIVAL_GUIDE = "survival_guide";
    private static final String SURVIVAL_GUIDE_TYPE = "SurvivalGuide";
    private static final List<String> ALLOWED = List.of(SURVIVAL_GUIDE);
    private static final int MAX_BUTTON_DEPTH = 6;
    private static final int MAX_BUTTONS_PER_WINDOW = 24;
    private static final int MAX_TEXT_LENGTH = 300;

    private UiWindows() { }

    private record WindowEntry(
            String windowId,
            String className,
            String title,
            String text,
            UIElementInterface element,
            KahluaTable table,
            boolean closable,
            List<ButtonEntry> buttons) { }

    private record ButtonEntry(
            int index,
            String internal,
            String text,
            boolean enabled,
            KahluaTable table) { }

    /** Main thread. Visible top-level elements of {@code UIManager.UI} plus pause/speed state and clickable buttons. */
    public static Map<String, Object> list() {
        List<WindowEntry> entries = collectWindows();
        List<Object> windows = new ArrayList<>(entries.size());
        boolean guideVisible = false;
        for (WindowEntry entry : entries) {
            String key = SURVIVAL_GUIDE_TYPE.equals(entry.className()) ? SURVIVAL_GUIDE : null;
            guideVisible |= key != null;
            List<Object> buttons = new ArrayList<>(entry.buttons().size());
            for (ButtonEntry btn : entry.buttons()) {
                buttons.add(Json.obj(
                        "index", btn.index(),
                        "internal", btn.internal(),
                        "text", btn.text(),
                        "enabled", btn.enabled()));
            }
            windows.add(Json.obj(
                    "windowId", entry.windowId(),
                    "className", entry.className(),
                    "title", entry.title(),
                    "text", entry.text(),
                    "closable", entry.closable(),
                    "buttons", buttons,
                    "x", round(entry.element().getX()),
                    "y", round(entry.element().getY()),
                    "width", round(entry.element().getWidth()),
                    "height", round(entry.element().getHeight()),
                    "dismissKey", key));
        }
        int gameSpeed = currentGameSpeed();
        return Json.obj(
                "paused", gameSpeed == 0,
                "gameSpeed", gameSpeed,
                "windows", windows,
                "survivalGuideVisible", guideVisible,
                "showSurvivalGuideOption", Core.getInstance().getOptionShowSurvivalGuide(),
                "dismissable", ALLOWED);
    }

    /**
     * Main thread. Generic UI action:
     * <ul>
     *   <li>{@code {"action":"click_button","windowId":"ISModalDialog#0","buttonIndex":0 | "internal":"YES" | "buttonText":"是"}}</li>
     *   <li>{@code {"action":"close","windowId":"SurvivalGuide#0"}}</li>
     *   <li>{@code {"action":"set_speed","speed":1}}</li>
     * </ul>
     */
    public static Map<String, Object> action(Request request) {
        String kind = request.requireString("action").trim().toLowerCase(Locale.ROOT);
        return switch (kind) {
            case "click_button" -> clickButton(request);
            case "close" -> closeWindow(request);
            case "set_speed" -> setSpeed(request);
            default -> throw new ApiException(400, "unknown_ui_action",
                    "unknown ui action '" + kind + "'; expected click_button, close, or set_speed");
        };
    }

    private static Map<String, Object> clickButton(Request request) {
        WindowEntry win = resolveWindow(request);
        List<ButtonEntry> buttons = win.buttons();
        if (buttons.isEmpty()) {
            throw new ApiException(409, "no_buttons", "window '" + win.windowId() + "' has no visible clickable buttons");
        }
        ButtonEntry chosen = selectButton(request, buttons, win.windowId());
        if (!chosen.enabled()) {
            throw new ApiException(409, "button_disabled",
                    "button #" + chosen.index() + " (" + chosen.text() + ") on " + win.windowId() + " is disabled");
        }
        Object forceClick = LuaManager.thread.tableget(chosen.table(), "forceClick");
        if (forceClick == null) {
            throw new ApiException(409, "button_not_clickable",
                    "button #" + chosen.index() + " on " + win.windowId() + " has no forceClick handler");
        }
        Object[] result = LuaManager.thread.pcall(forceClick, new Object[] { chosen.table() });
        if (result == null || result.length == 0 || !Boolean.TRUE.equals(result[0])) {
            String err = result != null && result.length > 1 ? String.valueOf(result[1]) : "lua pcall failed";
            throw new ApiException(500, "ui_click_failed", "forceClick failed on " + win.windowId() + ": " + err);
        }
        boolean stillVisible = isElementVisible(win.element());
        int speedNow = currentGameSpeed();
        return Json.obj(
                "action", "click_button",
                "windowId", win.windowId(),
                "className", win.className(),
                "clicked", Json.obj("index", chosen.index(), "internal", chosen.internal(), "text", chosen.text()),
                "windowStillVisible", stillVisible,
                "gameSpeed", speedNow,
                "paused", speedNow == 0);
    }

    private static Map<String, Object> closeWindow(Request request) {
        WindowEntry win = resolveWindow(request);
        if (win.table() == null) {
            throw new ApiException(409, "window_not_closable",
                    "window '" + win.windowId() + "' is an engine HUD element, not a closable Lua UI window");
        }
        String method = invokeCloseMethod(win.table());
        if (method == null) {
            throw new ApiException(409, "window_not_closable",
                    "window '" + win.windowId() + "' exposes none of close / onClose / destroy / setVisible");
        }
        boolean stillVisible = isElementVisible(win.element());
        int speedNow = currentGameSpeed();
        return Json.obj(
                "action", "close",
                "windowId", win.windowId(),
                "className", win.className(),
                "method", method,
                "windowStillVisible", stillVisible,
                "gameSpeed", speedNow,
                "paused", speedNow == 0);
    }

    private static Map<String, Object> setSpeed(Request request) {
        SpeedControls controls = UIManager.getSpeedControls();
        if (controls == null) {
            throw new ApiException(409, "no_speed_controls", "SpeedControls is not available in the current state");
        }
        double rawSpeed = request.requireNumber("speed");
        if (rawSpeed != Math.rint(rawSpeed) || rawSpeed < 0 || rawSpeed > 4) {
            throw new ApiException(400, "invalid_speed", "speed must be an integer in 0..4, got " + rawSpeed);
        }
        int speed = (int) rawSpeed;
        int before = controls.getCurrentGameSpeed();
        controls.SetCurrentGameSpeed(speed);
        int after = controls.getCurrentGameSpeed();
        return Json.obj(
                "action", "set_speed",
                "speedBefore", before,
                "gameSpeed", after,
                "paused", after == 0);
    }

    private static WindowEntry resolveWindow(Request request) {
        String wanted = request.requireString("windowId").trim();
        List<WindowEntry> entries = collectWindows();
        for (WindowEntry entry : entries) {
            if (entry.windowId().equals(wanted)) {
                return entry;
            }
        }
        List<WindowEntry> byClass = new ArrayList<>();
        for (WindowEntry entry : entries) {
            if (entry.className().equalsIgnoreCase(wanted)) {
                byClass.add(entry);
            }
        }
        if (byClass.size() == 1) {
            return byClass.get(0);
        }
        if (byClass.size() > 1) {
            List<String> ids = new ArrayList<>(byClass.size());
            for (WindowEntry e : byClass) {
                ids.add(e.windowId());
            }
            throw new ApiException(409, "ambiguous_window",
                    "multiple visible windows match '" + wanted + "'; specify exact windowId", Json.obj("matches", ids));
        }
        List<String> available = new ArrayList<>(entries.size());
        for (WindowEntry e : entries) {
            available.add(e.windowId());
        }
        throw new ApiException(404, "window_not_found",
                "no visible window with id '" + wanted + "'", Json.obj("available", available));
    }

    private static ButtonEntry selectButton(Request request, List<ButtonEntry> buttons, String windowId) {
        double rawIndex = request.number("buttonIndex", -1);
        int index = (int) rawIndex;
        if (request.has("buttonIndex")) {
            if (rawIndex != Math.rint(rawIndex) || index < 0) {
                throw ApiException.badRequest("'buttonIndex' must be a non-negative integer");
            }
            for (ButtonEntry btn : buttons) {
                if (btn.index() == index) {
                    return btn;
                }
            }
            throw new ApiException(404, "button_not_found",
                    "no button at index " + index + " on " + windowId);
        }
        String internal = request.string("internal", "").trim();
        if (!internal.isEmpty()) {
            for (ButtonEntry btn : buttons) {
                if (btn.internal() != null && btn.internal().equalsIgnoreCase(internal)) {
                    return btn;
                }
            }
            throw new ApiException(404, "button_not_found",
                    "no button with internal='" + internal + "' on " + windowId);
        }
        String text = request.string("buttonText", "").trim();
        if (!text.isEmpty()) {
            for (ButtonEntry btn : buttons) {
                if (btn.text() != null && btn.text().equalsIgnoreCase(text)) {
                    return btn;
                }
            }
            String lower = text.toLowerCase(Locale.ROOT);
            for (ButtonEntry btn : buttons) {
                if (btn.text() != null && btn.text().toLowerCase(Locale.ROOT).contains(lower)) {
                    return btn;
                }
            }
            throw new ApiException(404, "button_not_found",
                    "no button matching text '" + text + "' on " + windowId);
        }
        throw ApiException.badRequest("click_button requires one of: buttonIndex, internal, or buttonText");
    }

    private static String invokeCloseMethod(KahluaTable table) {
        for (String name : new String[] { "close", "onClose", "destroy" }) {
            Object fn = LuaManager.thread.tableget(table, name);
            if (fn != null) {
                Object[] res = LuaManager.thread.pcall(fn, new Object[] { table });
                if (res != null && res.length > 0 && Boolean.TRUE.equals(res[0])) {
                    return name;
                }
            }
        }
        Object setVisible = LuaManager.thread.tableget(table, "setVisible");
        if (setVisible != null) {
            Object[] res = LuaManager.thread.pcall(setVisible, new Object[] { table, Boolean.FALSE });
            if (res != null && res.length > 0 && Boolean.TRUE.equals(res[0])) {
                return "setVisible(false)";
            }
        }
        return null;
    }

    /** Legacy endpoint retained for backward compatibility with older scripts; prefer {@code POST /ui/action}. */
    public static Map<String, Object> dismiss(Request request) {
        String target = request.string("target", SURVIVAL_GUIDE);
        if (!SURVIVAL_GUIDE.equals(target)) {
            throw new ApiException(400, "dismiss_not_allowed", "only these targets may be dismissed: " + ALLOWED,
                    Json.obj("allowed", ALLOWED, "target", target));
        }
        boolean persist = request.flag("persist", false);

        Core core = Core.getInstance();
        boolean optionWas = core.getOptionShowSurvivalGuide();
        core.setOptionShowSurvivalGuide(false);
        boolean persisted = false;
        if (persist) {
            try {
                core.saveOptions();
                persisted = true;
            } catch (IOException e) {
                throw new ApiException(500, "save_options_failed", "Core.saveOptions failed: " + e.getMessage());
            }
        }

        boolean wasVisible = false;
        boolean closed = false;
        KahluaTable instance = survivalGuideInstance();
        if (instance != null && isListedAndVisible(instance)) {
            wasVisible = true;
            Object setVisible = LuaManager.thread.tableget(instance, "setVisible");
            if (setVisible != null) {
                Object[] result = LuaManager.thread.pcall(setVisible, new Object[] { instance, Boolean.FALSE });
                closed = result != null && result.length > 0 && Boolean.TRUE.equals(result[0]);
            }
            if (closed) {
                closed = !isListedAndVisible(instance);
            }
        }
        return Json.obj("target", SURVIVAL_GUIDE, "wasVisible", wasVisible, "dismissed", closed,
                "optionWas", optionWas, "optionNow", core.getOptionShowSurvivalGuide(), "persisted", persisted);
    }

    private static List<WindowEntry> collectWindows() {
        List<WindowEntry> entries = new ArrayList<>();
        Map<String, Integer> counts = new HashMap<>();
        for (UIElementInterface element : snapshot()) {
            if (!Boolean.TRUE.equals(element.isVisible())) {
                continue;
            }
            KahluaTable table = element instanceof UIElement ui ? ui.getTable() : null;
            String className = className(element, table);
            int seq = counts.getOrDefault(className, 0);
            counts.put(className, seq + 1);
            String windowId = className + "#" + seq;
            String title = stringField(table, "title");
            String text = extractText(table);
            boolean closable = table != null && hasAnyMethod(table, "close", "onClose", "destroy", "setVisible");
            List<ButtonEntry> buttons = new ArrayList<>();
            if (element instanceof UIElement ui) {
                collectButtons(ui, 0, buttons);
            }
            entries.add(new WindowEntry(windowId, className, title, text, element, table, closable, buttons));
        }
        return entries;
    }

    private static void collectButtons(UIElement parent, int depth, List<ButtonEntry> out) {
        if (depth > MAX_BUTTON_DEPTH || out.size() >= MAX_BUTTONS_PER_WINDOW) {
            return;
        }
        ArrayList<UIElement> children = parent.getControls();
        if (children == null || children.isEmpty()) {
            return;
        }
        for (UIElement child : children) {
            if (out.size() >= MAX_BUTTONS_PER_WINDOW) {
                return;
            }
            if (child == null || !Boolean.TRUE.equals(child.isVisible())) {
                continue;
            }
            KahluaTable table = child.getTable();
            if (table != null && isButton(child, table)) {
                String internal = stringField(table, "internal");
                String label = stringField(table, "title");
                Object enableObj = LuaManager.thread.tableget(table, "enable");
                boolean enabled = !Boolean.FALSE.equals(enableObj);
                out.add(new ButtonEntry(out.size(), internal, label, enabled, table));
            }
            collectButtons(child, depth + 1, out);
        }
    }

    private static boolean isButton(UIElement element, KahluaTable table) {
        String type = className(element, table);
        if ("ISButton".equals(type)) {
            return true;
        }
        return LuaManager.thread.tableget(table, "forceClick") != null
                && LuaManager.thread.tableget(table, "onclick") != null;
    }

    private static boolean hasAnyMethod(KahluaTable table, String... names) {
        for (String name : names) {
            if (LuaManager.thread.tableget(table, name) != null) {
                return true;
            }
        }
        return false;
    }

    private static String extractText(KahluaTable table) {
        if (table == null) {
            return null;
        }
        for (String field : new String[] { "text", "message", "richText" }) {
            String value = stringField(table, field);
            if (value != null) {
                String single = value.replaceAll("\\s+", " ").trim();
                return single.length() <= MAX_TEXT_LENGTH ? single : single.substring(0, MAX_TEXT_LENGTH - 1) + "…";
            }
        }
        return null;
    }

    private static String stringField(KahluaTable table, String field) {
        if (table == null) {
            return null;
        }
        Object raw = LuaManager.thread.tableget(table, field);
        if (raw instanceof String text && !text.isBlank()) {
            return text.trim();
        }
        return null;
    }

    private static int currentGameSpeed() {
        SpeedControls controls = UIManager.getSpeedControls();
        return controls == null ? 1 : controls.getCurrentGameSpeed();
    }

    private static boolean isElementVisible(UIElementInterface target) {
        for (UIElementInterface element : snapshot()) {
            if (element == target) {
                return Boolean.TRUE.equals(element.isVisible());
            }
        }
        return false;
    }

    private static boolean isListedAndVisible(KahluaTable instance) {
        for (UIElementInterface element : snapshot()) {
            if (element instanceof UIElement ui && ui.getTable() == instance) {
                return Boolean.TRUE.equals(element.isVisible());
            }
        }
        return false;
    }

    private static KahluaTable survivalGuideInstance() {
        Object global = LuaManager.env.rawget(SURVIVAL_GUIDE_TYPE);
        Object instance = global instanceof KahluaTable table ? table.rawget("instance") : null;
        return instance instanceof KahluaTable result ? result : null;
    }

    private static List<UIElementInterface> snapshot() {
        return new ArrayList<>(UIManager.getUI());
    }

    private static String className(UIElementInterface element, KahluaTable table) {
        if (table != null && LuaManager.thread.tableget(table, "Type") instanceof String type) {
            return type;
        }
        return element.getClass().getSimpleName();
    }

    private static long round(Double value) {
        return value == null ? 0 : Math.round(value);
    }
}
