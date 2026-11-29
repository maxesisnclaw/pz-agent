package pzagent.action;

import pzagent.game.Lua;
import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.world.WorldDoors;
import zombie.characters.IsoPlayer;
import zombie.iso.objects.IsoWindow;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Map;

/**
 * climb_window: climbs through a window that is neither locked nor barricaded. A closed window is opened first with
 * the vanilla timed actions (walk next to it, ISOpenCloseWindow, ISClimbThroughWindow). Smashing is not an option here:
 * a locked window answers {@code window_locked}, a barricaded one {@code window_barricaded}, and a broken pane that
 * still has glass in it {@code window_broken_glass}.
 */
public final class ClimbWindowAction {
    /** Online the window state is confirmed by the server: how long (walk to the window + open + confirmation) before the climb is given up. */
    private static final long OPEN_CONFIRM_TIMEOUT_MS = 90000;
    /** The open action left the queue but the window is still shut: grace for the server round trip. */
    private static final long OPEN_GONE_GRACE_MS = 3000;

    /** Climbs waiting for their window to be confirmed open (main thread only). */
    private static final List<Pending> PENDING = new ArrayList<>();

    private static final class Pending {
        final IsoPlayer player;
        final IsoWindow window;
        final String key;
        final se.krka.kahlua.vm.KahluaTable openAction;
        final long deadlineMs = System.currentTimeMillis() + OPEN_CONFIRM_TIMEOUT_MS;
        long openGoneSinceMs;

        Pending(IsoPlayer player, IsoWindow window, String key, se.krka.kahlua.vm.KahluaTable openAction) {
            this.player = player;
            this.window = window;
            this.key = key;
            this.openAction = openAction;
        }
    }

    private ClimbWindowAction() { }

    public static Map<String, Object> run(IsoPlayer player, Request request) {
        WorldDoors.Found found = WorldDoors.resolve(request.requireString("objectKey"));
        if (!(found.object() instanceof IsoWindow window) || !found.type().equals(WorldDoors.WINDOW)) {
            throw ApiException.conflict("not_a_window", found.key() + " is not a glass window");
        }
        if (window.isBarricaded()) {
            throw ApiException.conflict("window_barricaded", "the window at " + found.key() + " is barricaded");
        }
        if (WorldDoors.isLocked(window)) {
            throw ApiException.conflict("window_locked", "the window at " + found.key() + " is locked; the bridge never smashes glass");
        }
        if ((window.isSmashed() || window.isDestroyed()) && !window.isGlassRemoved()) {
            throw ApiException.conflict("window_broken_glass", "the window at " + found.key() + " is smashed with glass left in the frame");
        }
        // the vanilla context menu walks to a tile next to the window on whichever side is closer (keeps the queue)
        if (!Lua.truthy(Lua.call("luautils", "walkAdjWindowOrDoor", player, found.square(), window, true))) {
            throw ApiException.conflict("unreachable", "no free tile next to " + found.key());
        }
        List<Map<String, Object>> queued = new ArrayList<>();
        boolean accepted = true;
        boolean wasOpen = window.IsOpen();
        if (!wasOpen && !window.isSmashed()) {
            // B42 online: ISOpenCloseWindow only asks the server; the window is still shut when a climb queued right behind it
            // is validated, and the game drops that climb silently. So the climb is queued once the open is confirmed (tick()).
            se.krka.kahlua.vm.KahluaTable open = TimedActions.newAction("ISOpenCloseWindow", player, window);
            accepted &= queue(open, "ISOpenCloseWindow", found.key(), queued);
            PENDING.removeIf(entry -> entry.key.equals(found.key()));
            PENDING.add(new Pending(player, window, found.key(), open));
            queued.add(Json.obj("type", "ISClimbThroughWindow", "objectKey", found.key(), "deferred", true));
            return Json.obj("accepted", accepted, "queued", queued, "wasOpen", false, "deferredClimb", true);
        }
        accepted &= queue(TimedActions.newAction("ISClimbThroughWindow", player, window, 0), "ISClimbThroughWindow", found.key(), queued);
        return Json.obj("accepted", accepted, "queued", queued, "wasOpen", wasOpen, "deferredClimb", false);
    }

    /** Every game tick (main thread): queues the climbs whose window the server has opened by now. */
    public static void tick() {
        if (PENDING.isEmpty()) {
            return;
        }
        long now = System.currentTimeMillis();
        Iterator<Pending> iterator = PENDING.iterator();
        while (iterator.hasNext()) {
            Pending pending = iterator.next();
            try {
                if (pending.player.isDead() || now > pending.deadlineMs) {
                    iterator.remove();
                } else if (pending.window.IsOpen()) {
                    iterator.remove();
                    TimedActions.enqueue(TimedActions.newAction("ISClimbThroughWindow", pending.player, pending.window, 0));
                } else if (!TimedActions.isQueued(pending.openAction)) {
                    // the open is over (or was cleared by someone): wait a moment for the server, then give up
                    if (pending.openGoneSinceMs == 0) {
                        pending.openGoneSinceMs = now;
                    } else if (now - pending.openGoneSinceMs > OPEN_GONE_GRACE_MS) {
                        iterator.remove();
                    }
                }
            } catch (RuntimeException e) {
                iterator.remove();
                System.err.println("[pz-agent] deferred window climb dropped: " + e);
            }
        }
    }

    private static boolean queue(se.krka.kahlua.vm.KahluaTable action, String type, String key, List<Map<String, Object>> queued) {
        boolean accepted = TimedActions.enqueue(action);
        queued.add(Json.obj("type", type, "objectKey", key));
        return accepted;
    }
}
