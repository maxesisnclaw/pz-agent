package pzagent.action;

import pzagent.game.Lua;
import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.world.WorldDoors;
import se.krka.kahlua.vm.KahluaTable;
import zombie.characters.IsoPlayer;
import zombie.iso.IsoGridSquare;
import zombie.iso.SpriteDetails.IsoFlagType;
import zombie.iso.objects.IsoCurtain;
import zombie.iso.objects.IsoDoor;
import zombie.iso.objects.IsoWindow;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * door_toggle: open/close/lock/unlock doors and windows, and draw/open curtains, through the vanilla timed actions.
 *
 * With `preferSide:"inside"` a close or a lock is performed from the opening's interior tile: the walk to that tile is
 * queued in front of the action (the action queue runs in order), so the character can never shut or lock an exterior
 * door from the street. The game itself only lets a door be locked from a square that is not flagged `exterior`
 * (ISLockDoor.isValid), which is the rule this option follows.
 */
public final class DoorAction {
    private static final String ANY = "any";
    private static final String INSIDE = "inside";

    private DoorAction() { }

    public static Map<String, Object> run(IsoPlayer player, Request request) {
        WorldDoors.Found found = WorldDoors.resolve(request.requireString("objectKey"));
        String op = request.requireString("op");
        String preferSide = request.string("preferSide", ANY);
        if (!preferSide.equals(ANY) && !preferSide.equals(INSIDE)) {
            throw ApiException.badRequest("preferSide must be any|inside");
        }
        boolean inside = preferSide.equals(INSIDE);
        return switch (op) {
            case "open", "close", "toggle" -> openClose(player, found, op, inside);
            case "lock", "unlock" -> lock(player, found, op.equals("lock"), inside);
            case "curtain_toggle" -> curtain(player, found, inside);
            default -> throw ApiException.badRequest("op must be open|close|toggle|lock|unlock|curtain_toggle");
        };
    }

    /**
     * Curtains, exactly the way ISWorldObjectContextMenu.onOpenCloseCurtain does it: a free curtain tile is walked onto,
     * a blocked one falls back to luautils.walkAdjWindowOrDoor (the tile on the player's room side, then any reachable
     * neighbour, diagonal included). The bridge used to refuse with `unreachable` whenever the curtain's own tile was
     * blocked, which is what left six curtains undrawn in a house whose window tiles had furniture in front of them.
     */
    private static Map<String, Object> curtain(IsoPlayer player, WorldDoors.Found found, boolean preferInside) {
        Object owner = found.object();
        IsoGridSquare curtainSquare;
        if (found.object() instanceof IsoWindow window && window.HasCurtains() != null) {
            IsoCurtain curtain = window.HasCurtains();
            owner = curtain;
            curtainSquare = curtain.getSquare();
        } else if (found.object() instanceof IsoDoor door && door.HasCurtains() != null) {
            curtainSquare = door.getSheetSquare();
        } else {
            throw ApiException.conflict("no_curtain", found.type() + " has no curtain");
        }
        if (curtainSquare == null) {
            throw ApiException.conflict("no_curtain", found.type() + " has no curtain tile");
        }

        // already within reach of the curtain: the action only needs the character next to it (ISOpenCloseCurtain:isValid
        // is always true) — but with preferSide:"inside" only from a tile that is really on the interior side, otherwise a
        // character standing in the street next to the window queues an action that silently does nothing
        IsoGridSquare inside = preferInside ? WorldDoors.insideSquare(found.object(), found.square()) : null;
        IsoGridSquare here = player.getSquare();
        boolean atCurtain = here != null && here.getZ() == curtainSquare.getZ()
                && (here == curtainSquare || reachableNeighbour(here, curtainSquare));
        if (atCurtain && (!preferInside || insideSide(here, inside))) {
            return queueCurtain(player, owner, found, here, false, true);
        }
        if (preferInside) {
            IsoGridSquare stand = standInside(player, found);
            boolean walked = walkTo(player, stand, found);
            return queueCurtain(player, owner, found, stand, walked, insideSide(stand, inside));
        }
        // vanilla step 1: the curtain's own tile when nothing stands on it
        if (curtainSquare.isFree(false)) {
            boolean walked = walkTo(player, curtainSquare, found);
            return queueCurtain(player, owner, found, curtainSquare, walked, false);
        }
        // vanilla step 2: the game's own reachable-tile search around the curtain
        if (Lua.truthy(Lua.call("luautils", "walkAdjWindowOrDoor", player, curtainSquare, owner, true))) {
            return queueCurtain(player, owner, found, curtainSquare, true, false);
        }
        throw ApiException.conflict("unreachable", "no reachable tile next to " + found.key()
                + " (the curtain tile is blocked and so are its neighbours)");
    }

    /** True when the tile is on the opening's inner side: it has a room/building and, when the inside tile knows its
     *  building, it is that same building (a tile in the street has neither). */
    private static boolean insideSide(IsoGridSquare square, IsoGridSquare inside) {
        if (square == null || !WorldDoors.isInterior(square)) {
            return false;
        }
        if (inside == null) {
            return true;
        }
        if (inside.getBuilding() != null && square.getBuilding() != null) {
            return inside.getBuilding() == square.getBuilding();
        }
        if (inside.getBuildingDef() != null) {
            return WorldDoors.defOf(square) == inside.getBuildingDef();
        }
        return true;
    }

    private static Map<String, Object> queueCurtain(IsoPlayer player, Object owner, WorldDoors.Found found,
                                                    IsoGridSquare stand, boolean walked, boolean inside) {
        KahluaTable action = TimedActions.newAction("ISOpenCloseCurtain", player, owner);
        boolean accepted = TimedActions.enqueue(action);
        return Json.obj("accepted", accepted, "walkQueued", walked, "standOn", xyz(stand), "inside", inside,
                "queued", List.of(Json.obj("type", "ISOpenCloseCurtain", "objectKey", found.key(), "op", "curtain_toggle")));
    }

    private static Map<String, Object> openClose(IsoPlayer player, WorldDoors.Found found, String op, boolean preferInside) {
        boolean open = WorldDoors.isOpen(found.object());
        if ((op.equals("open") && open) || (op.equals("close") && !open)) {
            return Json.obj("accepted", false, "note", "already in the requested state",
                    "open", open, "locked", WorldDoors.isLocked(found.object()));
        }
        if (op.equals("open") && WorldDoors.isLocked(found.object())) {
            throw ApiException.conflict("locked", found.type() + " is locked; unlock it first");
        }
        String actionClass = found.type().equals(WorldDoors.WINDOW) ? "ISOpenCloseWindow" : "ISOpenCloseDoor";
        if (op.equals("close") && preferInside) {
            IsoGridSquare stand = standInside(player, found);
            boolean walked = walkTo(player, stand, found);
            KahluaTable action = TimedActions.newAction(actionClass, player, found.object());
            boolean accepted = TimedActions.enqueue(action);
            return Json.obj("accepted", accepted, "preferSide", INSIDE, "walkQueued", walked, "standOn", xyz(stand),
                    "queued", List.of(Json.obj("type", actionClass, "objectKey", found.key(), "op", op)));
        }
        walkBeside(player, found);
        KahluaTable action = TimedActions.newAction(actionClass, player, found.object());
        boolean accepted = TimedActions.enqueue(action);
        return Json.obj("accepted", accepted,
                "queued", List.of(Json.obj("type", actionClass, "objectKey", found.key(), "op", op)));
    }

    private static Map<String, Object> lock(IsoPlayer player, WorldDoors.Found found, boolean lock, boolean preferInside) {
        if (!found.type().equals(WorldDoors.DOOR)) {
            throw ApiException.conflict("unsupported", "only doors can be locked or unlocked");
        }
        boolean locked = WorldDoors.isLocked(found.object());
        if (locked == lock) {
            return Json.obj("accepted", false, "note", "already in the requested state", "locked", locked);
        }
        if (preferInside) {
            IsoGridSquare stand = standInside(player, found);
            boolean atStand = player.getSquare() == stand;
            // the game drops ISLockDoor silently unless the character's square is not flagged exterior (or a key is carried)
            if (lock && atStand && stand.has(IsoFlagType.exterior) && !holdsKey(player, found)) {
                throw ApiException.conflict("outside_lock",
                        "the game only locks a door from its interior side (ISLockDoor.isValid: the current square must not be flagged exterior)");
            }
            boolean walked = walkTo(player, stand, found);
            KahluaTable action = TimedActions.newAction("ISLockDoor", player, found.object(), lock);
            boolean accepted = TimedActions.enqueue(action);
            return Json.obj("accepted", accepted, "preferSide", INSIDE, "walkQueued", walked, "standOn", xyz(stand),
                    "queued", List.of(Json.obj("type", "ISLockDoor", "objectKey", found.key(), "op", lock ? "lock" : "unlock")));
        }
        walkBeside(player, found);
        KahluaTable action = TimedActions.newAction("ISLockDoor", player, found.object(), lock);
        boolean accepted = TimedActions.enqueue(action);
        return Json.obj("accepted", accepted,
                "queued", List.of(Json.obj("type", "ISLockDoor", "objectKey", found.key(), "op", lock ? "lock" : "unlock")));
    }

    /**
     * The tile the character has to stand on for an inside-side interaction: one step inside from the opening — not the
     * opening's own square, because path-finding to a window tile that a bed stands next to walks the character around
     * the house and in through the street side — or, when that tile is taken, the interior tile itself, then a
     * neighbouring interior tile, straight before diagonal, nearest to the character, the same order
     * AdjacentFreeTileFinder uses.
     */
    private static IsoGridSquare standInside(IsoPlayer player, WorldDoors.Found found) {
        WorldDoors.Sides sides = WorldDoors.sides(found.object(), found.square());
        IsoGridSquare inside = sides.inside();
        if (inside == null) {
            throw ApiException.conflict("no_inside_tile", found.key() + " has no interior side (both tiles are on the same side of the wall)");
        }
        IsoGridSquare deeper = oneStepInside(inside, sides.outside());
        if (deeper != null) {
            return deeper;
        }
        // the opening's own square is the last resort: a walk to it from inside can go around the house when the tile in
        // front of the window is taken (a bed under the window), and the character then acts from the street
        boolean ownSquare = inside == found.square();
        List<IsoGridSquare> straight = neighbours(inside, false);
        List<IsoGridSquare> diagonal = neighbours(inside, true);
        List<IsoGridSquare> order = new ArrayList<>();
        if (!ownSquare) {
            order.add(inside);
        }
        for (IsoGridSquare square : straight) {
            if (square != null && square != found.square()) {
                order.add(square);
            }
        }
        for (IsoGridSquare square : diagonal) {
            if (square != null && square != found.square()) {
                order.add(square);
            }
        }
        if (ownSquare) {
            order.add(inside);
        }
        for (IsoGridSquare square : order) {
            int ring = square == inside ? 0 : (diagonal.contains(square) ? 2 : 1);
            IsoGridSquare best = candidate(player, inside, square, ring);
            if (best != null) {
                return best;
            }
        }
        throw ApiException.conflict("no_inside_tile", "no interior tile next to " + found.key()
                + " can be stood on (the tiles in front of it are blocked); nothing is done from the street");
    }

    /** The tile one step further inside than the opening's interior tile (along the wall normal), when it is walkable. */
    private static IsoGridSquare oneStepInside(IsoGridSquare inside, IsoGridSquare outside) {
        if (outside == null) {
            return null;
        }
        int dx = inside.getX() - outside.getX();
        int dy = inside.getY() - outside.getY();
        if (Math.abs(dx) + Math.abs(dy) != 1) {
            return null; // not the two tiles of one wall: no normal to follow
        }
        IsoGridSquare deeper = zombie.iso.IsoWorld.instance.currentCell.getGridSquare(
                inside.getX() + dx, inside.getY() + dy, inside.getZ());
        if (deeper == null || !deeper.canStand() || !insideSide(deeper, inside)) {
            return null;
        }
        return deeper;
    }

    private static IsoGridSquare candidate(IsoPlayer player, IsoGridSquare inside, IsoGridSquare square, int ring) {
        if (square == null || !square.canStand()) {
            return null;
        }
        // a fallback tile has to stay on the interior side, otherwise the character would step back outside
        if (ring > 0 && !WorldDoors.isInterior(square)) {
            return null;
        }
        if (ring == 2) {
            // diagonals only when both orthogonal tiles between are walkable (no cutting a wall corner)
            int dx = square.getX() - inside.getX();
            int dy = square.getY() - inside.getY();
            IsoGridSquare a = zombie.iso.IsoWorld.instance.currentCell.getGridSquare(inside.getX() + dx, inside.getY(), inside.getZ());
            IsoGridSquare b = zombie.iso.IsoWorld.instance.currentCell.getGridSquare(inside.getX(), inside.getY() + dy, inside.getZ());
            if (a == null || b == null || !a.canStand() || !b.canStand()) {
                return null;
            }
        }
        return square;
    }

    private static List<IsoGridSquare> neighbours(IsoGridSquare square, boolean diagonal) {
        int[][] steps = diagonal
                ? new int[][] {{-1, -1}, {1, -1}, {-1, 1}, {1, 1}}
                : new int[][] {{0, -1}, {1, 0}, {0, 1}, {-1, 0}};
        List<IsoGridSquare> squares = new ArrayList<>();
        for (int[] step : steps) {
            squares.add(zombie.iso.IsoWorld.instance.currentCell.getGridSquare(
                    square.getX() + step[0], square.getY() + step[1], square.getZ()));
        }
        return squares;
    }

    /** True when the two tiles are the same or share an edge (what an interaction needs). */
    private static boolean reachableNeighbour(IsoGridSquare a, IsoGridSquare b) {
        return a.getZ() == b.getZ() && Math.abs(a.getX() - b.getX()) + Math.abs(a.getY() - b.getY()) <= 1;
    }

    private static boolean holdsKey(IsoPlayer player, WorldDoors.Found found) {
        if (!(found.object() instanceof IsoDoor door)) {
            return false;
        }
        return player.getInventory().haveThisKeyId(door.checkKeyId()) != null;
    }

    private static boolean walkTo(IsoPlayer player, IsoGridSquare square, WorldDoors.Found found) {
        if (player.getSquare() == square) {
            return false;
        }
        if (!square.canStand()) {
            throw ApiException.conflict("unreachable", "the tile " + square.getX() + "," + square.getY() + "," + square.getZ()
                    + " next to " + found.key() + " cannot be stood on");
        }
        if (!TimedActions.enqueue(TimedActions.newAction("ISWalkToTimedAction", player, square))) {
            throw ApiException.conflict("unreachable", "the walk to the inside tile of " + found.key() + " was not accepted");
        }
        return true;
    }

    private static Map<String, Object> xyz(IsoGridSquare square) {
        return Json.obj("x", square.getX(), "y", square.getY(), "z", square.getZ());
    }

    private static void walkBeside(IsoPlayer player, WorldDoors.Found found) {
        boolean reachable = Lua.truthy(Lua.call("luautils", "walkAdjWindowOrDoor",
                player, found.square(), found.object(), true));
        if (!reachable) {
            throw ApiException.conflict("unreachable", "no free tile next to " + found.key());
        }
    }
}
