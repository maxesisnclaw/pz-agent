package pzagent.action;

import pzagent.game.GameThread;
import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.world.Round;
import pzagent.world.Squares;
import zombie.AttackType;
import zombie.characters.IsoPlayer;
import zombie.characters.IsoZombie;
import zombie.iso.IsoWorld;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * POST /action/attack: face one zombie and swing once.
 *
 * <p>Read out of the shipped jar: a melee swing is aimed by the character's forward direction — the hit list is built
 * with {@code IsoGameCharacter.getForwardDirection()} ({@code CombatManager.calcValidTargets}), not with the mouse
 * reticle, which only feeds the aim vector used by firearms. The swing itself is the same entry the left mouse button
 * uses: {@code IsoPlayer.pressedAttack()} → {@code CombatManager.pressedAttack(player)}, which sets
 * {@code initiateAttack/attackStarted}, picks the attack type from the weapon ({@code WeaponType.getPossibleAttack()},
 * or {@code UNARMED} when {@code isDoShove()}), and computes the attack vars. Shove and stomp are that same path with
 * {@code setDoShove(true)}: {@code SwipeStatePlayer.enter} then turns a prone target within 0.6 tiles into
 * {@code AttackStomp}.
 */
public final class AttackAction {
    private static final double DEFAULT_REACH = 3.2;
    /** Past this the swing has nothing in front of it (the game's own melee reach is the weapon's maxRange). */
    private static final double NAMED_TARGET_REACH = 6.0;
    private static final long SWING_POLL_MS = 70;
    private static final long SWING_TIMEOUT_MS = 2_500;
    private static final long REFUSED_GRACE_MS = 600;

    /** What one attack call carries over to the polling loop (all game objects are only touched on the main thread). */
    public record Pending(IsoZombie target, int targetId, String requestedMode, int killsBefore,
                          double distanceAtStart, long startedMs) { }

    private record Sample(boolean attacking, AttackType attackType, boolean targetAlive, boolean knockedDown,
                          double distance, int kills) { }

    private AttackAction() { }

    /** Main thread. Faces the target and presses the attack button; the outcome is read by {@link #await}. */
    public static Pending begin(IsoPlayer player, Request request) {
        String mode = request.string("mode", "auto");
        if (!mode.equals("auto") && !mode.equals("melee") && !mode.equals("shove")) {
            throw ApiException.badRequest("'mode' must be auto, melee or shove");
        }
        IsoZombie target = findTarget(player, request);
        double distance = Squares.distance(player, target.getX(), target.getY());
        double dx = target.getX() - player.getX();
        double dy = target.getY() - player.getY();
        double length = Math.hypot(dx, dy);
        if (length > 0) {
            player.setForwardDirection((float) (dx / length), (float) (dy / length));
        }
        boolean shove = switch (mode) {
            case "melee" -> false;
            case "shove" -> true;
            default -> !player.isWeaponReady() || (target.isKnockedDown() && distance < 0.6);
        };
        player.setDoShove(shove);
        int killsBefore = player.getZombieKills();
        int targetId = target.zombieId;
        player.pressedAttack();
        return new Pending(target, targetId, mode, killsBefore, distance, System.currentTimeMillis());
    }

    /** HTTP thread: waits for the swing to finish and reports what it did. */
    public static Map<String, Object> await(Pending pending) throws Exception {
        long deadline = pending.startedMs() + SWING_TIMEOUT_MS;
        boolean sawAttack = false;
        AttackType executed = null;
        Sample last = null;
        while (System.currentTimeMillis() < deadline) {
            Thread.sleep(SWING_POLL_MS);
            last = GameThread.call(() -> sample(pending));
            if (last.attackType() != null) {
                executed = last.attackType();
            }
            if (last.attacking()) {
                sawAttack = true;
            } else if (sawAttack || System.currentTimeMillis() - pending.startedMs() > REFUSED_GRACE_MS) {
                break;
            }
        }
        if (last == null) {
            throw new ApiException(504, "attack_timeout", "the game did not answer during the swing");
        }
        if (!sawAttack && executed == null) {
            Map<String, Object> detail = GameThread.call(() -> {
                IsoPlayer player = IsoPlayer.getInstance();
                return Json.obj("weaponReady", player.isWeaponReady(), "doShove",
                        player.isDoShove(), "handToHand", player.canPerformHandToHandCombat(),
                        "bannedAttacking", player.isBannedAttacking());
            });
            throw new ApiException(409, "attack_refused",
                    "the game refused the attack (pressedAttack returned without starting one)", detail);
        }
        return Json.obj(
                "accepted", true,
                "mode", label(executed, sawAttack),
                "targetId", pending.targetId(),
                "targetAlive", last.targetAlive(),
                "targetKnockedDown", last.knockedDown(),
                "distance", Round.two(last.distance()),
                "zombieKills", last.kills(),
                "kills", last.kills() - pending.killsBefore());
    }

    private static Sample sample(Pending pending) {
        IsoPlayer player = IsoPlayer.getInstance();
        AttackType type = player.getAttackType();
        IsoZombie target = pending.target();
        return new Sample(
                player.isAttacking() || player.isAttackStarted(),
                type == null || type == AttackType.NONE ? null : type,
                !target.isDead(),
                target.isKnockedDown(),
                Squares.distance(player, target.getX(), target.getY()),
                player.getZombieKills());
    }

    private static String label(AttackType type, boolean swung) {
        if (type == null) {
            return swung ? "melee" : "none";
        }
        if (type == AttackType.STOMP) {
            return "stomp";
        }
        if (type == AttackType.SHOVE) {
            return "shove";
        }
        return "melee";
    }

    /**
     * The zombie named by {@code targetId} (its own {@code zombieId}), else the closest to {@code x,y}, else the closest
     * on the character's floor inside the reach.
     */
    private static IsoZombie findTarget(IsoPlayer player, Request request) {
        List<IsoZombie> candidates = new ArrayList<>();
        for (Object raw : IsoWorld.instance.currentCell.getZombieList().toArray()) {
            if (raw instanceof IsoZombie zombie && zombie != null && !zombie.isDead()
                    && Math.abs(zombie.getZ() - player.getZ()) < 1.0) {
                candidates.add(zombie);
            }
        }
        if (candidates.isEmpty()) {
            throw ApiException.conflict("no_target", "no zombie is loaded on this floor");
        }
        if (request.has("targetId")) {
            int wanted = (int) request.requireNumber("targetId");
            for (IsoZombie zombie : candidates) {
                if (zombie.zombieId == wanted) {
                    if (Squares.distance(player, zombie.getX(), zombie.getY()) > NAMED_TARGET_REACH) {
                        throw ApiException.conflict("target_out_of_reach", "zombie " + wanted + " is farther than "
                                + NAMED_TARGET_REACH + " tiles");
                    }
                    return zombie;
                }
            }
            throw ApiException.notFound("target_not_found", "no loaded zombie with id " + wanted);
        }
        double refX = request.has("x") ? request.requireNumber("x") : player.getX();
        double refY = request.has("y") ? request.requireNumber("y") : player.getY();
        double reach = DEFAULT_REACH;
        IsoZombie best = null;
        double bestDistance = Double.POSITIVE_INFINITY;
        for (IsoZombie zombie : candidates) {
            double distance = Squares.distance(player, zombie.getX(), zombie.getY());
            double reference = Math.hypot(zombie.getX() - refX, zombie.getY() - refY);
            if (reference > reach) {
                continue;
            }
            // a prone zombie in front of the character is the one to finish first
            double score = zombie.isKnockedDown() ? distance - 1.0 : distance;
            if (score < bestDistance) {
                best = zombie;
                bestDistance = score;
            }
        }
        if (best == null) {
            throw ApiException.conflict("no_target", "no zombie within " + Round.two(reach) + " tiles");
        }
        return best;
    }
}
