package pzagent.cerebellum;

/**
 * The yes/no rules behind the navigator's habit of pulling an open door shut behind the character (bridge 0.7.1), kept apart from the
 * game types so they can be tested without the game (bridge/test.ps1). The navigator measures; this class decides.
 *
 * <p>The door sits on the shared edge of two squares A (the side the character came from) and B (the side it went to). "Past" is how far
 * the character stands beyond the door plane on B's side along the A-to-B axis (0 on the plane, 0.5 at B's centre); "lateral" is how far
 * it stands off that axis.
 */
final class DoorCourtesy {
    private DoorCourtesy() { }

    /** The door is pulled shut once the character has cleared the frame by this much... */
    static final float PAST_MIN = 0.6f;
    /** ...and is still within this of the plane (farther on, the moment is gone: the next door gets its turn, this one stays open). */
    static final float PAST_MAX = 1.3f;
    /** The character has to be this close to the line through the door (walked straight through, not past the side of the frame). */
    static final float LATERAL_MAX = 0.9f;
    /** Any zombie (standing or fallen) this close to the door's middle is in or at the frame: a door cannot be shut on it, and shutting it on the face of one that is coming is no use. */
    static final float ZOMBIE_CLEAR = 1.25f;

    /** One side of the door is inside a building (a room), the other is not: the door of the house, not a door within it. */
    static boolean exteriorDoor(boolean roomOnSideA, boolean roomOnSideB) {
        return roomOnSideA != roomOnSideB;
    }

    /** The character stands in the 0.6-1.3 tile band beyond the door plane, on the line through it. */
    static boolean inWindow(float past, float lateral) {
        return past >= PAST_MIN && past <= PAST_MAX && lateral <= LATERAL_MAX;
    }

    /** No zombie is at the frame (an infinite distance when none is known). */
    static boolean zombieFree(float nearestZombieToDoor) {
        return nearestZombieToDoor >= ZOMBIE_CLEAR;
    }

    /**
     * Pull the door shut now? {@code escape}: a retreat (peel_retreat's way out of a house) takes every door it passes behind it, an
     * ordinary walk only the door of the house. Never twice for one door in one trip, never a door that is shut already, never with
     * the order's {@code autoCloseDoors} off.
     */
    static boolean shouldClose(boolean enabled, boolean escape, boolean exterior, boolean doorOpen, boolean alreadyTaken,
                               float past, float lateral, float nearestZombieToDoor) {
        return enabled && doorOpen && !alreadyTaken && (escape || exterior) && inWindow(past, lateral) && zombieFree(nearestZombieToDoor);
    }

    /** One number for a door edge, the same whichever side it is crossed from (a to b or b to a). */
    static long key(int ax, int ay, int bx, int by, int z) {
        boolean swap = ax > bx || (ax == bx && ay > by);
        long x1 = swap ? bx : ax;
        long y1 = swap ? by : ay;
        long x2 = swap ? ax : bx;
        long y2 = swap ? ay : by;
        return ((((x1 & 0xFFFFL) * 0x10001L + (y1 & 0xFFFFL)) * 0x10001L + (x2 & 0xFFFFL)) * 0x10001L + (y2 & 0xFFFFL)) * 31L + (z + 4);
    }
}
