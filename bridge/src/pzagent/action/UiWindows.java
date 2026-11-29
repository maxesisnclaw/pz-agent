package pzagent.action;

import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import se.krka.kahlua.vm.KahluaTable;
import zombie.Lua.LuaManager;
import zombie.core.Core;
import zombie.ui.UIElement;
import zombie.ui.UIElementInterface;
import zombie.ui.UIManager;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Read-only window listing plus a strictly white-listed dismiss.
 *
 * <p>B42.22.2 facts (javap + {@code media/lua/client/SurvivalGuide/SurvivalGuide.lua}): there is no Java-side survival
 * guide manager. The guide is the Lua class {@code SurvivalGuide} (an {@code ISCollapsableWindowJoypad}, its
 * {@code Type} is {@code "SurvivalGuide"}); its single instance lives in the Lua global {@code SurvivalGuide.instance},
 * (title "Survival Guide", first entry "Walking & Running") is created on {@code Events.OnGameStart}, and hides itself when {@code Core.getOptionShowSurvivalGuide()} is false.
 * Its own {@code SurvivalGuide:setVisible(false)} also restores the game speed and the joypad focus, so that method
 * is what the dismiss calls (never the tick box handler, which pops a "press F1" modal dialog).
 *
 * <p>The only dismissable target is {@code survival_guide}. Anything else is refused: spawn-point choice, character
 * creation, faction / safehouse invitations, trade windows and panels the user opened by hand must stay untouched.
 */
public final class UiWindows {
    public static final String SURVIVAL_GUIDE = "survival_guide";
    private static final String SURVIVAL_GUIDE_TYPE = "SurvivalGuide";
    private static final List<String> ALLOWED = List.of(SURVIVAL_GUIDE);

    private UiWindows() { }

    /** Main thread. Visible top-level elements of {@code UIManager.UI}: Lua class name, title (if any), size. */
    public static Map<String, Object> list() {
        List<Object> windows = new ArrayList<>();
        boolean guideVisible = false;
        for (UIElementInterface element : snapshot()) {
            if (!Boolean.TRUE.equals(element.isVisible())) {
                continue;
            }
            KahluaTable table = element instanceof UIElement ui ? ui.getTable() : null;
            String className = className(element, table);
            String title = title(table);
            String key = SURVIVAL_GUIDE_TYPE.equals(className) ? SURVIVAL_GUIDE : null;
            guideVisible |= key != null;
            windows.add(Json.obj(
                    "className", className,
                    "title", title,
                    "x", round(element.getX()), "y", round(element.getY()),
                    "width", round(element.getWidth()), "height", round(element.getHeight()),
                    "dismissKey", key));
        }
        return Json.obj(
                "windows", windows,
                "survivalGuideVisible", guideVisible,
                "showSurvivalGuideOption", Core.getInstance().getOptionShowSurvivalGuide(),
                "dismissable", ALLOWED);
    }

    /** Main thread. Body: {@code {"target":"survival_guide","persist":false}}. */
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
                Object[] result = LuaManager.thread.pcall(setVisible, new Object[] {instance, Boolean.FALSE});
                closed = result != null && result.length > 0 && Boolean.TRUE.equals(result[0]);
            }
            if (closed) {
                closed = !isListedAndVisible(instance);
            }
        }
        return Json.obj("target", SURVIVAL_GUIDE, "wasVisible", wasVisible, "dismissed", closed,
                "optionWas", optionWas, "optionNow", core.getOptionShowSurvivalGuide(), "persisted", persisted);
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

    private static String title(KahluaTable table) {
        if (table != null && LuaManager.thread.tableget(table, "title") instanceof String text && !text.isEmpty()) {
            return text;
        }
        return null;
    }

    private static long round(Double value) {
        return value == null ? 0 : Math.round(value);
    }
}
