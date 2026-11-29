package pzagent.world;

import zombie.characters.IsoPlayer;
import zombie.characters.IsoZombie;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoWorld;
import zombie.iso.LosUtil;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

/** Distance-sorted view of the zombies the client currently knows about (main thread only). */
public final class Zombies {
    public record Sighting(IsoZombie zombie, double distance) { }

    private Zombies() { }

    public static List<Sighting> byDistance(IsoPlayer player) {
        List<Sighting> sightings = new ArrayList<>();
        for (Object raw : IsoWorld.instance.currentCell.getZombieList().toArray()) {
            IsoZombie zombie = (IsoZombie) raw;
            if (zombie != null && !zombie.isDead()) {
                sightings.add(new Sighting(zombie, Squares.distance(player, zombie.getX(), zombie.getY())));
            }
        }
        sightings.sort(Comparator.comparingDouble(Sighting::distance));
        return sightings;
    }

    public static boolean onSameFloor(IsoPlayer player, IsoZombie zombie) {
        return Math.abs(zombie.getZ() - player.getZ()) < 1.0;
    }

    /** Distance to the closest living zombie on the player's floor, or +infinity when there is none. */
    public static double nearestOnSameFloor(IsoPlayer player) {
        for (Sighting sighting : byDistance(player)) {
            if (onSameFloor(player, sighting.zombie())) {
                return sighting.distance();
            }
        }
        return Double.POSITIVE_INFINITY;
    }

    /**
     * Closest zombie on the player's floor that matters for a walk with the given clearance. With
     * {@code ignoreWalled} a zombie that is not in the player's building and cannot see the player through a wall is
     * skipped; a zombie at or beyond the clearance ends the search because nothing farther can trigger an abort.
     */
    public static double nearestRelevant(IsoPlayer player, boolean ignoreWalled, double clearance) {
        for (Sighting sighting : byDistance(player)) {
            if (!onSameFloor(player, sighting.zombie())) {
                continue;
            }
            if (sighting.distance() >= clearance || !ignoreWalled || !walledOff(player, sighting.zombie())) {
                return sighting.distance();
            }
        }
        return Double.POSITIVE_INFINITY;
    }

    /** The player is in a building and the zombie is in that very building. */
    public static boolean sameBuilding(IsoPlayer player, IsoZombie zombie) {
        IsoGridSquare own = player.getCurrentSquare();
        IsoGridSquare theirs = zombie.getCurrentSquare();
        return own != null && theirs != null && own.getBuilding() != null && own.getBuilding() == theirs.getBuilding();
    }

    /** Same building and the very same room (a non-null room on both sides). */
    public static boolean sameRoom(IsoPlayer player, IsoZombie zombie) {
        IsoGridSquare own = player.getCurrentSquare();
        IsoGridSquare theirs = zombie.getCurrentSquare();
        return own != null && theirs != null && own.getRoom() != null && own.getRoom() == theirs.getRoom();
    }

    /**
     * Line of sight between the player and the zombie as the game's own vision code sees it
     * ({@code LosUtil.lineClear}, doors treated as they are). Anything but {@code Blocked} counts as visible; an unloaded
     * square counts as visible so the guard errs on the side of stopping.
     */
    public static boolean visible(IsoPlayer player, IsoZombie zombie) {
        IsoGridSquare own = player.getCurrentSquare();
        IsoGridSquare theirs = zombie.getCurrentSquare();
        if (own == null || theirs == null) {
            return true;
        }
        LosUtil.TestResults result = LosUtil.lineClear(IsoWorld.instance.currentCell,
                own.getX(), own.getY(), own.getZ(), theirs.getX(), theirs.getY(), theirs.getZ(), false);
        return result != LosUtil.TestResults.Blocked;
    }

    /** Outside the player's building and hidden behind a wall: not a reason to cancel a walk. */
    public static boolean walledOff(IsoPlayer player, IsoZombie zombie) {
        return !sameBuilding(player, zombie) && !visible(player, zombie);
    }
}
