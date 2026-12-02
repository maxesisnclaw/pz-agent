package pzagent.cerebellum;

import zombie.characters.IsoGameCharacter;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoObject;
import zombie.iso.SpriteDetails.IsoFlagType;
import zombie.iso.objects.IsoDoor;
import zombie.iso.objects.IsoThumpable;
import zombie.iso.objects.IsoWindow;
import zombie.iso.objects.IsoWindowFrame;

/**
 * Edge semantics between two orthogonally adjacent squares. Walls, doors, windows and low fences are all drawn on the N or
 * W edge of a square (a south / east opening sits on the neighbouring outer square), so every edge is owned by exactly one
 * square. Open edges are decided by flag bits alone (nanoseconds); only an edge that carries some flag is looked at with the
 * object API. Main thread only; the object found by the last {@link #classify} call is left in {@link #object}.
 */
final class Edges {
    static final int OPEN = 0;
    static final int DOOR_OPEN = 1;
    static final int DOOR_OPENABLE = 2;
    static final int DOOR_LOCKED = 3;
    static final int DOOR_BLOCKED = 4;
    static final int WINDOW_CLIMB = 5;
    static final int WINDOW_BLOCKED = 6;
    static final int HOP_LOW = 7;
    static final int WALL = 8;
    static final int NO_SQUARE = 9;
    static final int SQUARE_BLOCKED = 10;
    /** A step along a staircase axis: onto the bottom tile, between tiles, off the top tile onto the landing of the next floor (or the way back down). */
    static final int STAIRS = 11;

    private static final String[] NAMES = {
        "open", "door_open", "door_openable", "door_locked", "door_blocked", "window_climb", "window_blocked",
        "hop_low", "wall", "unloaded", "square_blocked", "stairs"
    };

    /** The door / window / fence object found by the last classify() call, or null. */
    static IsoObject object;

    private Edges() { }

    static String name(int kind) {
        return NAMES[kind];
    }

    static boolean isPassableKind(int kind) {
        return kind == OPEN || kind == DOOR_OPEN || kind == DOOR_OPENABLE;
    }

    /** A square a character can stand on: loaded, floored, not solid, no tree, no vehicle. */
    static boolean standable(IsoGridSquare square) {
        return square != null && square.TreatAsSolidFloor() && square.isFree(false) && !square.isVehicleIntersecting()
                && !square.HasStairs();
    }

    /** True when the square carries any edge flag that could make its N or W edge anything but open ground. */
    static boolean edgeFlagged(IsoGridSquare owner, boolean north) {
        if (north) {
            return owner.has(IsoFlagType.collideN) || owner.has(IsoFlagType.doorN) || owner.has(IsoFlagType.windowN)
                    || owner.has(IsoFlagType.WindowN) || owner.has(IsoFlagType.HoppableN)
                    || owner.has(IsoFlagType.TallHoppableN) || owner.has(IsoFlagType.DoorWallN) || owner.has(IsoFlagType.WallN);
        }
        return owner.has(IsoFlagType.collideW) || owner.has(IsoFlagType.doorW) || owner.has(IsoFlagType.windowW)
                || owner.has(IsoFlagType.WindowW) || owner.has(IsoFlagType.HoppableW)
                || owner.has(IsoFlagType.TallHoppableW) || owner.has(IsoFlagType.DoorWallW) || owner.has(IsoFlagType.WallW);
    }

    /**
     * Classifies the step a -> b (orthogonal neighbours). {@code actor} supplies keys / climb checks; {@code from} the
     * side the actor will stand on when it touches a door (a locked door opens from the inside).
     */
    static int classify(IsoGridSquare a, IsoGridSquare b, IsoGameCharacter actor) {
        object = null;
        if (a == null || b == null) {
            return NO_SQUARE;
        }
        if (!standable(b)) {
            return SQUARE_BLOCKED;
        }
        return classifyEdge(a, b, actor);
    }

    /** classify() for a destination the caller already knows to be standable (saves the repeated standable() probes). */
    static int classifyEdge(IsoGridSquare a, IsoGridSquare b, IsoGameCharacter actor) {
        object = null;
        int dx = b.getX() - a.getX();
        int dy = b.getY() - a.getY();
        IsoGridSquare owner;
        boolean north;
        if (dy < 0) {
            owner = a;
            north = true;
        } else if (dy > 0) {
            owner = b;
            north = true;
        } else if (dx < 0) {
            owner = a;
            north = false;
        } else {
            owner = b;
            north = false;
        }
        if (!edgeFlagged(owner, north)) {
            // no flag on the edge: open ground unless the engine's own collision test says otherwise (0.7.2)
            return engineBlocks(a, b) ? WALL : OPEN;
        }
        return classifyFlagged(a, b, actor);
    }

    /**
     * Bridge 0.7.2: what the engine itself answers for the step a -> b, the very two questions {@code IsoMovingObject.DoCollide} puts
     * ({@code IsoGridSquare.testCollideAdjacent}): the square's collision rule {@code CalculateCollide(b, false, false, false)} (what
     * fills {@code collideMatrix}: wall / solid / solidtrans / hoppable / stairs / sloped-surface rules, diagonals included) and the
     * special objects (thumpable walls and solids, doors) found by {@code testCollideSpecialObjects}. Asked only where the flag
     * tests above found the edge open, so a door, a window, a low fence or a flight is still read by the object API and a closed
     * door that can be pushed open stays passable: this never turns a flagged edge into anything. The planner must not call an
     * edge open that the body cannot walk (the leg it blacklists afterwards is the symptom, not the cause).
     */
    static boolean engineBlocks(IsoGridSquare a, IsoGridSquare b) {
        return a.CalculateCollide(b, false, false, false) || a.testCollideSpecialObjects(b) != null;
    }

    /** Door / window / low-fence flags on one edge: the only edges worth the (slow) object API. A flag-only wall is just a wall. */
    private static boolean edgeSpecial(IsoGridSquare owner, boolean north) {
        if (north) {
            return owner.has(IsoFlagType.doorN) || owner.has(IsoFlagType.windowN) || owner.has(IsoFlagType.WindowN)
                    || owner.has(IsoFlagType.HoppableN) || owner.has(IsoFlagType.DoorWallN);
        }
        return owner.has(IsoFlagType.doorW) || owner.has(IsoFlagType.windowW) || owner.has(IsoFlagType.WindowW)
                || owner.has(IsoFlagType.HoppableW) || owner.has(IsoFlagType.DoorWallW);
    }

    /** The object-API half of classifyEdge, for callers that already know the shared edge carries a flag. */
    static int classifyFlagged(IsoGridSquare a, IsoGridSquare b, IsoGameCharacter actor) {
        object = null;
        int ddx = b.getX() - a.getX();
        int ddy = b.getY() - a.getY();
        boolean northEdge = ddy != 0;
        IsoGridSquare edgeOwner = northEdge ? (ddy < 0 ? a : b) : (ddx < 0 ? a : b);
        if (!edgeSpecial(edgeOwner, northEdge)) {
            return WALL;
        }
        IsoObject door = a.getDoorTo(b);
        if (door != null) {
            object = door;
            return doorKind(door, a, actor);
        }
        IsoWindow window = a.getWindowTo(b);
        if (window != null) {
            object = window;
            if (window.isBarricaded()) {
                return WINDOW_BLOCKED;
            }
            // 0.7.4: a smashed window whose glass is still in the frame is never a way through — climbing it cuts the
            // hands and legs open (the engine's own IsoPlayer.updateFootInjuries / the climb's glass damage). Clearing the
            // glass (the game's RemoveGlass interaction) makes it climbable, not the smash itself.
            if (window.isSmashed() && !window.isGlassRemoved()) {
                return WINDOW_BLOCKED;
            }
            if (window.canClimbThrough(actor)) {
                return WINDOW_CLIMB;
            }
            // closed but not locked: the navigator opens it (ToggleWindow) and then climbs through
            boolean openable = !window.IsOpen() && !window.isLocked() && !window.isPermaLocked() && !window.isSmashed()
                    && !window.isDestroyed() && !window.isInvincible();
            return openable ? WINDOW_CLIMB : WINDOW_BLOCKED;
        }
        IsoThumpable windowThumpable = a.getWindowThumpableTo(b);
        if (windowThumpable != null) {
            object = windowThumpable;
            return windowThumpable.canClimbThrough(actor) ? WINDOW_CLIMB : WINDOW_BLOCKED;
        }
        IsoWindowFrame frame = a.getWindowFrameTo(b);
        if (frame != null) {
            object = frame;
            return frame.canClimbThrough(actor) ? WINDOW_CLIMB : WINDOW_BLOCKED;
        }
        IsoObject hop = a.getHoppableTo(b);
        if (hop != null) {
            object = hop;
            return HOP_LOW;
        }
        if (a.isWallTo(b) || a.isBlockedTo(b) || engineBlocks(a, b)) {
            return WALL;
        }
        return OPEN;
    }

    private static int doorKind(IsoObject door, IsoGridSquare from, IsoGameCharacter actor) {
        if (door instanceof IsoDoor d) {
            if (d.IsOpen()) {
                return DOOR_OPEN;
            }
            if (d.isBarricaded() || d.isObstructed()) {
                return DOOR_BLOCKED;
            }
            if (d.getSprite() != null && d.getSprite().getProperties() != null
                    && d.getSprite().getProperties().has(zombie.core.properties.IsoPropertyType.GARAGE_DOOR)) {
                return DOOR_BLOCKED;
            }
            boolean locked = d.isLocked() || d.isLockedByKey() || customLock(d);
            if (!locked) {
                return DOOR_OPENABLE;
            }
            if (hasKey(actor, d.getKeyId()) || openableFromInside(from, d)) {
                return DOOR_OPENABLE;
            }
            return DOOR_LOCKED;
        }
        if (door instanceof IsoThumpable t) {
            if (t.IsOpen()) {
                return DOOR_OPEN;
            }
            if (t.isBarricaded() || t.isObstructed()) {
                return DOOR_BLOCKED;
            }
            boolean lockedKind = t.isLockedByKey() || t.isLocked() || t.isLockedByPadlock() || t.getLockedByCode() > 0;
            if (!lockedKind) {
                return DOOR_OPENABLE;
            }
            boolean outside = from.has(IsoFlagType.exterior);
            if (!outside && t.getLockedByCode() <= 0 && !t.isLockedByPadlock()) {
                return DOOR_OPENABLE;
            }
            if (hasKey(actor, t.getKeyId()) && t.getLockedByCode() <= 0) {
                return DOOR_OPENABLE;
            }
            return DOOR_LOCKED;
        }
        return DOOR_BLOCKED;
    }

    private static boolean customLock(IsoDoor d) {
        Object value = d.getModData() == null ? null : d.getModData().rawget("CustomLock");
        return value instanceof Boolean b && b;
    }

    private static boolean hasKey(IsoGameCharacter actor, int keyId) {
        return actor != null && actor.getInventory() != null && keyId != -1 && actor.getInventory().haveThisKeyId(keyId) != null;
    }

    /** Mirrors IsoDoor.canBeOpenFromInside for a character standing on {@code from}. */
    private static boolean openableFromInside(IsoGridSquare from, IsoDoor d) {
        if (from == null || from.isOutside() || from.getRoom() == null) {
            return false;
        }
        IsoGridSquare own = d.getSquare();
        IsoGridSquare opposite = own == null ? null : own.getCell().getGridSquare(
                own.getX() - (d.isNorth() ? 0 : 1), own.getY() - (d.isNorth() ? 1 : 0), own.getZ());
        boolean sameRoom = own != null && from.getRoom() == own.getRoom()
                || opposite != null && from.getRoom() == opposite.getRoom();
        return sameRoom && !d.getProperties().has("forceLocked");
    }
}
