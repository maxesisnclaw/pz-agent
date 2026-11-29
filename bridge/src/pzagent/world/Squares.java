package pzagent.world;

import zombie.characters.IsoPlayer;
import zombie.iso.IsoCell;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoWorld;

import java.util.ArrayList;
import java.util.List;

/** Grid-square neighbourhood scans around the local player (main thread only). */
public final class Squares {
    private Squares() { }

    public static List<IsoGridSquare> around(IsoPlayer player, int radius) {
        IsoCell cell = IsoWorld.instance.currentCell;
        int centerX = (int) Math.floor(player.getX());
        int centerY = (int) Math.floor(player.getY());
        int z = (int) Math.floor(player.getZ());
        List<IsoGridSquare> squares = new ArrayList<>();
        for (int dx = -radius; dx <= radius; dx++) {
            for (int dy = -radius; dy <= radius; dy++) {
                IsoGridSquare square = cell.getGridSquare(centerX + dx, centerY + dy, z);
                if (square != null) {
                    squares.add(square);
                }
            }
        }
        return squares;
    }

    public static double distance(IsoPlayer player, double x, double y) {
        return Math.hypot(player.getX() - x, player.getY() - y);
    }

    public static double distanceToSquare(IsoPlayer player, IsoGridSquare square) {
        return distance(player, square.getX() + 0.5, square.getY() + 0.5);
    }

    public static int clampRadius(double requested, int fallback, int max) {
        int radius = Double.isNaN(requested) ? fallback : (int) Math.round(requested);
        return Math.max(1, Math.min(max, radius));
    }
}
