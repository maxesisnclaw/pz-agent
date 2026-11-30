package pzagent.cerebellum;

import zombie.iso.IsoCell;
import zombie.iso.IsoGridSquare;
import zombie.iso.SpriteDetails.IsoObjectType;

/**
 * Staircases the way B42.22.2 builds them (read from {@code IsoGridSquare.isSameStaircase / getApparentZ / CalculateCollide}
 * and {@code IsoMovingObject.doStairs}, not guessed). A flight is three squares of the LOWER floor in one line, each carrying one
 * {@code IsoObjectType}: the bottom tile (BN / BW), the middle tile (MN / MW) and the top tile (TN / TW). The climbing direction
 * is N (-y) for the N flights and W (-x) for the W flights, so a flight whose top tile is at (x, y) has its middle tile at
 * (x, y + 1) and its bottom tile at (x, y + 2); the W flight mirrors it on x. The foot (entrance) is the square just behind the
 * bottom tile, (x, y + 3) / (x + 3, y), and the landing is the square just beyond the top tile ON THE FLOOR ABOVE:
 * (x, y - 1, z + 1) / (x - 1, y, z + 1) ({@code CalculateCollide} lets a character go from a top tile to exactly that square).
 * The engine itself carries the height: {@code doStairs} puts {@code z} on the tile's slope each tick
 * ({@code getApparentZ}: bottom 0.01 -> 0.33, middle 0.33 -> 0.67, top 0.67 -> 1.0 along the axis), and on leaving a top tile it
 * rounds {@code z} to the floor above, so a hand that only walks the axis climbs without any z handling. Edge / bar tiles on the
 * sides ({@code collideW} / {@code WallN}) make a sideways entry a collision, so the only legal moves are along the axis.
 * Main thread only.
 */
final class Stairs {
    static final int NONE = 0;
    static final int BN = 1;
    static final int MN = 2;
    static final int TN = 3;
    static final int BW = 4;
    static final int MW = 5;
    static final int TW = 6;

    /** Direction indices shared with the navigator: 0 E (+x), 1 W (-x), 2 S (+y), 3 N (-y). */
    static final int[] DX = {1, -1, 0, 0};
    static final int[] DY = {0, 0, 1, -1};

    private Stairs() { }

    static int part(IsoGridSquare s) {
        if (s == null) {
            return NONE;
        }
        if (s.has(IsoObjectType.stairsBN)) {
            return BN;
        }
        if (s.has(IsoObjectType.stairsMN)) {
            return MN;
        }
        if (s.has(IsoObjectType.stairsTN)) {
            return TN;
        }
        if (s.has(IsoObjectType.stairsBW)) {
            return BW;
        }
        if (s.has(IsoObjectType.stairsMW)) {
            return MW;
        }
        if (s.has(IsoObjectType.stairsTW)) {
            return TW;
        }
        return NONE;
    }

    static boolean north(int part) {
        return part >= BN && part <= TN;
    }

    /** 0 bottom, 1 middle, 2 top. */
    static int rank(int part) {
        return (part - 1) % 3;
    }

    static String partName(int part) {
        switch (part) {
            case BN: return "BN";
            case MN: return "MN";
            case TN: return "TN";
            case BW: return "BW";
            case MW: return "MW";
            case TW: return "TW";
            default: return "";
        }
    }

    /**
     * The square reached by stepping from {@code cur} in direction {@code d} along a staircase, or null when that step is not a
     * staircase step: from a foot onto a bottom tile, along the tiles, off a top tile onto the landing above, from a landing
     * onto the top tile below, and back down off a bottom tile onto the foot. A step across a flight's side is never one.
     */
    static IsoGridSquare step(IsoCell cell, IsoGridSquare cur, int d) {
        int dx = DX[d];
        int dy = DY[d];
        int x = cur.getX();
        int y = cur.getY();
        int z = cur.getZ();
        int p = part(cur);
        if (p != NONE) {
            boolean n = north(p);
            if (n ? dx != 0 : dy != 0) {
                return null;
            }
            boolean up = n ? dy < 0 : dx < 0;
            int rank = rank(p);
            if (up) {
                if (rank < 2) {
                    IsoGridSquare next = cell.getGridSquare(x + dx, y + dy, z);
                    return part(next) == p + 1 ? next : null;
                }
                IsoGridSquare landing = cell.getGridSquare(x + dx, y + dy, z + 1);
                return Edges.standable(landing) ? landing : null;
            }
            if (rank > 0) {
                IsoGridSquare next = cell.getGridSquare(x + dx, y + dy, z);
                return part(next) == p - 1 ? next : null;
            }
            IsoGridSquare foot = cell.getGridSquare(x + dx, y + dy, z);
            return Edges.standable(foot) ? foot : null;
        }
        if (d == 3) {
            IsoGridSquare bottom = cell.getGridSquare(x, y - 1, z);
            return part(bottom) == BN && !Edges.edgeFlagged(cur, true) ? bottom : null;
        }
        if (d == 1) {
            IsoGridSquare bottom = cell.getGridSquare(x - 1, y, z);
            return part(bottom) == BW && !Edges.edgeFlagged(cur, false) ? bottom : null;
        }
        if (d == 2) {
            IsoGridSquare top = cell.getGridSquare(x, y + 1, z - 1);
            return part(top) == TN ? top : null;
        }
        IsoGridSquare top = cell.getGridSquare(x + 1, y, z - 1);
        return part(top) == TW ? top : null;
    }

    /** Follows a flight from its first tile (a bottom tile = up, a top tile = down) to the standable square at its far end, or null. */
    static IsoGridSquare exitOf(IsoCell cell, IsoGridSquare first) {
        int p = part(first);
        if (p == NONE || rank(p) == 1) {
            return null;
        }
        boolean up = rank(p) == 0;
        boolean n = north(p);
        int d = up ? (n ? 3 : 1) : (n ? 2 : 0);
        IsoGridSquare cur = first;
        for (int i = 0; i < 4; i++) {
            IsoGridSquare next = step(cell, cur, d);
            if (next == null) {
                return null;
            }
            if (part(next) == NONE) {
                return next;
            }
            cur = next;
        }
        return null;
    }
}
