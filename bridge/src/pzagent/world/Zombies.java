package pzagent.world;

import zombie.characters.IsoPlayer;
import zombie.characters.IsoZombie;
import zombie.inventory.InventoryItem;
import zombie.inventory.types.HandWeapon;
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

    /**
     * The melee weapon {@code IsoPlayer.pressedAttack} would swing: the primary-hand {@code HandWeapon}, or the game's own
     * {@code bareHands} when that hand holds no weapon — exactly the fallback {@code CombatManager.calculateAttackVars}
     * uses.
     */
    public static HandWeapon weapon(IsoPlayer player) {
        InventoryItem primary = player.getPrimaryHandItem();
        return primary instanceof HandWeapon hand ? hand : player.bareHands;
    }

    /**
     * The game's own melee reach: {@code HandWeapon.getMaxRange()} × {@code getRangeMod(character)}, the expression
     * {@code IsoGameCharacter.isMeleeAttackRange} compares the target against. {@code Base.BareHands} is 1.1 tiles, and
     * {@code pressedAttack} can only hit what is inside this, so a swing from farther is a whiff that leaves the character
     * open to the zombie it failed to reach.
     */
    public static double meleeReach(IsoPlayer player) {
        HandWeapon weapon = weapon(player);
        return weapon.getMaxRange(player) * weapon.getRangeMod(player);
    }

    /**
     * Whether a swing could reach this zombie at all, ignoring which way the character faces. This is the filter
     * {@code CombatManager.calcValidTarget} / {@code calcHitListShove} apply before a zombie can be hit: the same floor
     * ({@code |Δz| < 0.5}), inside the weapon's reach, no window or transparent wall between the two squares, and
     * {@code LosUtil.lineClear} neither {@code Blocked} nor {@code ClearThroughClosedDoor} — a closed door between two rooms
     * makes a zombie on the other side unhittable even at arm's length.
     */
    public static boolean meleeReachable(IsoPlayer player, IsoZombie zombie) {
        return meleeBlock(player, zombie) == null;
    }

    /** Why a swing cannot reach the zombie (see {@link #meleeReachable}), or {@code null} when it can. */
    public static String meleeBlock(IsoPlayer player, IsoZombie zombie) {
        if (!onSameFloor(player, zombie) || Math.abs(zombie.getZ() - player.getZ()) >= 0.5f) {
            return "floor";
        }
        double reach = meleeReach(player);
        double dx = zombie.getX() - player.getX();
        double dy = zombie.getY() - player.getY();
        if (dx * dx + dy * dy >= reach * reach) {
            return "range";
        }
        IsoGridSquare own = player.getCurrentSquare();
        IsoGridSquare theirs = zombie.getCurrentSquare();
        if (own == null || theirs == null) {
            return "unloaded";
        }
        if (own != theirs && theirs.isWindowBlockedTo(own)) {
            return "window";
        }
        if (theirs.getTransparentWallTo(own) != null) {
            return "wall";
        }
        LosUtil.TestResults result = LosUtil.lineClear(IsoWorld.instance.currentCell,
                own.getX(), own.getY(), own.getZ(), theirs.getX(), theirs.getY(), theirs.getZ(), false);
        if (result == LosUtil.TestResults.Blocked || result == LosUtil.TestResults.ClearThroughClosedDoor) {
            return "closed_door";
        }
        return null;
    }

    /**
     * The facing gate the game applies in {@code CombatManager.getNearestMeleeTargetPosAndDot}: the dot product of the
     * character's forward direction with the direction to the target must sit inside {@code [getMinAngle(), getMaxAngle()]}
     * ({@code Base.BareHands} is 0.5 → a 60° cone, halved again for a prone target). Facing the zombie is therefore part
     * of the swing, not a cosmetic detail.
     */
    public static float facingDot(IsoPlayer player, IsoZombie zombie) {
        return player.getDotWithForwardDirection(zombie.getX(), zombie.getY());
    }

    /** The lower edge of the facing cone for this zombie ({@code getMinAngle()}, divided by 1.5 when it is prone). */
    public static float minFacingDot(IsoPlayer player, IsoZombie zombie) {
        float min = weapon(player).getMinAngle();
        return zombie.isProne() ? min / 1.5f : min;
    }
}
