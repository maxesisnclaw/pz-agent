package pzagent.action;

import pzagent.http.ApiException;
import pzagent.json.Json;
import zombie.GameWindow;
import zombie.gameStates.GameLoadingState;

import java.lang.reflect.Field;
import java.util.Map;

/**
 * POST /debug/click_to_start: enters the game from the loading screen without a mouse.
 *
 * <p>What the screen waits for, read out of the jar: {@code GameLoadingState.update()} returns
 * {@link zombie.gameStates.GameStateMachine.StateAction#Remain} while the static {@code done} or the static
 * {@code showedClickToSkip} is false, then sets the instance field {@code forceDone} when
 * {@code Mouse.isButtonDown(0)} (or a joypad is active), and on the next frame returns {@code Continue} when
 * {@code forceDone} is set. Setting that same field is therefore exactly the click — no synthetic mouse input, and the
 * vanish/fade code around it is skipped just as it is for a real click.
 */
public final class ClickToStart {
    private ClickToStart() { }

    public static Map<String, Object> run() {
        Object current = GameWindow.states == null ? null : GameWindow.states.current;
        if (!(current instanceof GameLoadingState state)) {
            throw ApiException.conflict("not_loading", "current state is "
                    + (current == null ? "none" : current.getClass().getSimpleName()));
        }
        boolean done = staticFlag("done");
        boolean waitingForClick = staticFlag("showedClickToSkip");
        if (!done) {
            throw new ApiException(409, "still_loading",
                    "the game is still loading; the click is only accepted once loading is done",
                    Json.obj("loadingDone", false, "waitingForClick", waitingForClick));
        }
        setForceDone(state);
        return Json.obj("clicked", true, "loadingDone", true, "waitingForClick", waitingForClick,
                "note", "the state machine switches to IngameState on the next frame; poll /health");
    }

    /** `done` is static, `showedClickToSkip` is static; both are private in GameLoadingState. */
    private static boolean staticFlag(String name) {
        try {
            Field field = GameLoadingState.class.getDeclaredField(name);
            field.setAccessible(true);
            return field.getBoolean(null);
        } catch (ReflectiveOperationException e) {
            throw new ApiException(500, "reflection_failed", "GameLoadingState." + name + ": " + e);
        }
    }

    private static void setForceDone(GameLoadingState state) {
        try {
            Field field = GameLoadingState.class.getDeclaredField("forceDone");
            field.setAccessible(true);
            field.setBoolean(state, true);
        } catch (ReflectiveOperationException e) {
            throw new ApiException(500, "reflection_failed", "GameLoadingState.forceDone: " + e);
        }
    }
}
