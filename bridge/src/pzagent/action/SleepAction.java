package pzagent.action;

import pzagent.game.GameSession;
import pzagent.game.Lua;
import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.perception.BedsReport;
import pzagent.world.Round;
import pzagent.world.Squares;
import zombie.characters.IsoPlayer;
import zombie.characters.Stats;
import zombie.scripting.objects.MoodleType;

import java.util.Map;

/**
 * POST /action/sleep: walk next to the chosen bed the way the world context menu does (luautils.walkAdj, a plain
 * ISWalkToTimedAction) and, once there, run the vanilla {@code ISWorldObjectContextMenu.onSleepWalkToComplete} — the
 * function the "Sleep" menu entry ends in after its confirm dialog. It is the only place that sets the character up for
 * sleep: {@code setBed/setBedType/setForceWakeUpTime/setAsleepTime/setAsleep(true)}, with the game's own refusals
 * (zombies in sight, pain, panic) checked here first so the caller gets a code instead of a silent no-op.
 *
 * <p>Two details read out of {@code media/lua/client/ISUI/ISWorldObjectContextMenu.lua}: the function returns at once
 * unless {@code ExerciseEnded} is true (onConfirmSleep sets it right before calling), and it refuses while any zombie is
 * visible, chasing or very close. The pending sleep is supervised every game tick so a walk that never arrives does not
 * leave the character queueing forever.
 */
public final class SleepAction {
    private static final long REACH_TIMEOUT_MS = 30_000;
    private static final long FALL_ASLEEP_TIMEOUT_MS = 5_000;
    private static final double ADJACENT_TILES = 1.5;
    private static final int PLAYER_INDEX = 0;

    private static Pending pending;

    private record Pending(BedsReport.Found bed, long startedMs, boolean arrived) { }

    private SleepAction() { }

    public static Map<String, Object> run(IsoPlayer player, Request request) {
        BedsReport.Found bed = BedsReport.resolve(request.requireString("objectKey"));
        if (player.isAsleep()) {
            pending = null;
            return Json.obj("accepted", true, "alreadyAsleep", true, "objectKey", bed.key());
        }
        String refusal = refusal(player);
        if (refusal != null) {
            throw new ApiException(409, refusal, refusalMessage(refusal));
        }
        double distance = Squares.distanceToSquare(player, bed.square());
        if (!Lua.truthy(Lua.call("luautils", "walkAdj", player, bed.square(), true))) {
            throw ApiException.conflict("unreachable", "no free tile next to " + bed.key());
        }
        player.setVariable("ExerciseStarted", false);
        player.setVariable("ExerciseEnded", true);
        pending = new Pending(bed, System.currentTimeMillis(), distance <= ADJACENT_TILES);
        if (pending.arrived()) {
            fallAsleep(player, bed);
        }
        return Json.obj("accepted", true, "objectKey", bed.key(), "bedType", bed.bedType(),
                "distance", Round.two(distance),
                "note", "walking to the bed; /state.isAsleep turns true when the game puts the character to sleep");
    }

    /** Called once per game tick (main thread). */
    public static void tick() {
        Pending current = pending;
        if (current == null) {
            return;
        }
        if (!GameSession.isIngame()) {
            pending = null;
            return;
        }
        IsoPlayer player = IsoPlayer.getInstance();
        long now = System.currentTimeMillis();
        if (player.isAsleep()) {
            pending = null;
            return;
        }
        if (!current.arrived()) {
            if (Squares.distanceToSquare(player, current.bed().square()) <= ADJACENT_TILES) {
                pending = new Pending(current.bed(), current.startedMs(), true);
                fallAsleep(player, current.bed());
            } else if (now - current.startedMs() > REACH_TIMEOUT_MS) {
                pending = null;
                TimedActions.clear(player);
                warn("never reached " + current.bed().key() + " within " + REACH_TIMEOUT_MS + "ms");
            }
            return;
        }
        if (now - current.startedMs() > REACH_TIMEOUT_MS + FALL_ASLEEP_TIMEOUT_MS) {
            pending = null;
            warn("the game did not put the character to sleep at " + current.bed().key());
        }
    }

    private static void fallAsleep(IsoPlayer player, BedsReport.Found bed) {
        TimedActions.clear(player);
        player.StopAllActionQueue();
        Lua.call("ISWorldObjectContextMenu", "onSleepWalkToComplete", PLAYER_INDEX, bed.bed());
    }

    /** The refusals onSleepWalkToComplete makes, in the same order. */
    private static String refusal(IsoPlayer player) {
        Stats stats = player.getStats();
        if (stats.getNumVisibleZombies() > 0 || stats.getNumChasingZombies() > 0 || stats.getNumVeryCloseZombies() > 0) {
            return "not_safe";
        }
        if (player.getSleepingTabletEffect() < 2000) {
            if (player.getMoodles().getMoodleLevel(MoodleType.PAIN) >= 2
                    && stats.get(zombie.characters.CharacterStat.FATIGUE) <= 0.85) {
                return "pain_blocks_sleep";
            }
            if (player.getMoodles().getMoodleLevel(MoodleType.PANIC) >= 1) {
                return "panic_blocks_sleep";
            }
        }
        return null;
    }

    private static String refusalMessage(String code) {
        return switch (code) {
            case "not_safe" -> "a zombie is in sight, chasing or very close";
            case "pain_blocks_sleep" -> "pain level 2 or worse while not tired enough (the game's own rule)";
            case "panic_blocks_sleep" -> "panic level 1 or worse (the game's own rule)";
            default -> code;
        };
    }

    private static void warn(String message) {
        System.err.println("[pz-agent] sleep: " + message);
    }
}
