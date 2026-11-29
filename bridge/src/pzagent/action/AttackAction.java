package pzagent.action;

import pzagent.game.GameThread;
import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.world.Round;
import pzagent.world.Squares;
import pzagent.world.Zombies;
import zombie.AttackType;
import zombie.ai.State;
import zombie.ai.states.FishingState;
import zombie.ai.states.PlayerHitReactionState;
import zombie.characters.IsoGameCharacter;
import zombie.characters.IsoPlayer;
import zombie.characters.IsoZombie;
import zombie.core.skinnedmodel.animation.AnimationPlayer;
import zombie.iso.IsoWorld;
import zombie.network.fields.hit.HitInfo;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * POST /action/attack: face one zombie, swing once, and report what the game actually did.
 *
 * <p>Read out of the shipped jar, the parts that decide whether a swing lands:
 * <ul>
 *   <li>{@code IsoPlayer.pressedAttack()} only forwards to {@code CombatManager.pressedAttack(player)}.</li>
 *   <li>That method returns <b>without starting a swing</b> in exactly these cases (bytecode offsets in parentheses):
 *       already swinging ({@code isAttackStarted()}, 35), in {@code PlayerHitReactionState} — being hit by a zombie —
 *       (42), fishing (53), {@code !canPerformHandToHandCombat()} i.e. a heavy item is held (96), nothing ready in the
 *       hands and no shove asked for (108), and the multi-player hand-to-hand authorization check (311). Those silent
 *       returns are the {@code attack_refused} the live run hit: a character being mauled by the zombies it cannot reach
 *       is in hit-stun, so every press was swallowed.</li>
 *   <li>A swing can only hit what {@code IsoGameCharacter.isMeleeAttackRange} accepts: the same floor
 *       ({@code |Δz| < 0.5}) and within {@code getMaxRange() * getRangeMod()}; {@code Base.BareHands} is
 *       <b>MaxRange 1.1</b> (media/scripts/generated/items/weapon.txt). And {@code CombatManager.calcHitListShove} wants
 *       the facing dot at or above {@code getMinAngle()} (0.5 for bare hands) and {@code LosUtil.lineClear} clear of a
 *       closed door. So a shove from 1.6 tiles — where the runtime used to stop walking — has no target at all.</li>
 *   <li>A shove on a knocked-down zombie only becomes the stomp when it is closer than {@code SwipeStatePlayer}'s
 *       {@code MaxStompDistance = 0.6}, and {@code isStompingDisabled} allows it (the "auto prone attack" option, or the
 *       melee button being held).</li>
 *   <li>{@code WeaponType.UNARMED.getPossibleAttack()} contains only {@link AttackType#NONE}, so a bare-handed shove never
 *       reports an attack type — the bridge has to label it from the intent, not from {@code getAttackType()}.</li>
 * </ul>
 *
 * <p>Hence the order here: refuse a target the game cannot reach instead of swinging into the air, retry the press while
 * the refusal is transient (hit-stun), and report reach, whether the swing had a target, knockdown and kills.
 */
public final class AttackAction {
    private static final double DEFAULT_REACH = 3.2;
    /** Past this the swing has nothing in front of it (the game's own melee reach is the weapon's maxRange). */
    private static final double NAMED_TARGET_REACH = 6.0;
    /** {@code SwipeStatePlayer.MaxStompDistance}: closer than this a prone target is stomped instead of shoved. */
    private static final double STOMP_DISTANCE = 0.6;
    private static final long POLL_MS = 60;
    private static final long TOTAL_TIMEOUT_MS = 4_000;
    private static final long REPRESS_AFTER_MS = 220;
    /** The model turns toward a new forward direction over a few frames, so presses are cheap and plentiful. */
    private static final int MAX_PRESSES = 16;

    /** Mutable state of one attack call; every game object in it is only touched on the main thread. */
    public static final class Session {
        private final IsoZombie target;
        private final int targetId;
        private final String mode;
        private final boolean shove;
        private final int killsBefore;
        private final double reach;
        private final long startedMs = System.currentTimeMillis();
        private int attempts;
        private long lastPressMs;
        private boolean sawSwing;
        private boolean sawStomp;
        private boolean sawShove;
        private AttackType attackType;
        private boolean hitTarget;
        private int hitCount;
        private String refusal;
        private Map<String, Object> refusalFlags;
        /** Set when the refusal was the reach itself: the target slipped out of the swing between two presses. */
        private Map<String, Object> placement;

        Session(IsoZombie target, int targetId, String mode, boolean shove, int killsBefore, double reach) {
            this.target = target;
            this.targetId = targetId;
            this.mode = mode;
            this.shove = shove;
            this.killsBefore = killsBefore;
            this.reach = reach;
        }
    }

    /** One reading of the swing, taken on the main thread. */
    private record Read(boolean attacking, boolean shoving, AttackType attackType, boolean stomping, boolean alive,
                        boolean knockedDown, double distance, int kills) { }

    private AttackAction() { }

    /** Main thread. Resolves and faces the target, checks the game's own reach, then presses the attack button once. */
    public static Session begin(IsoPlayer player, Request request) {
        String requested = request.string("mode", "auto");
        if (!requested.equals("auto") && !requested.equals("melee") && !requested.equals("shove")
                && !requested.equals("stomp")) {
            throw ApiException.badRequest("'mode' must be auto, melee, shove or stomp");
        }
        IsoZombie target = findTarget(player, request);
        double distance = Squares.distance(player, target.getX(), target.getY());
        face(player, target);
        double reach = Zombies.meleeReach(player);

        boolean prone = target.isKnockedDown() || target.isProne();
        boolean shove = switch (requested) {
            case "melee" -> false;
            case "shove", "stomp" -> true;
            default -> prone || !player.isWeaponReady();
        };
        Map<String, Object> placement = placement(player, target, distance, reach);
        String blocked = (String) placement.get("blockedBy");
        if (blocked != null) {
            throw new ApiException(409, "target_out_of_reach", blocked, withPlacement(placement, player, target));
        }
        if (requested.equals("stomp")) {
            if (!prone) {
                throw new ApiException(409, "not_knocked_down", "zombie " + target.zombieId + " is standing; a stomp needs "
                        + "a knocked-down target", withPlacement(placement, player, target));
            }
            if (distance >= STOMP_DISTANCE) {
                throw new ApiException(409, "too_far_to_stomp", "zombie " + target.zombieId + " is "
                        + Round.two(distance) + " tiles away; a stomp lands closer than " + STOMP_DISTANCE
                        + " tiles, walk one step in", withPlacement(placement, player, target));
            }
        } else if (prone && distance >= STOMP_DISTANCE) {
            // a prone target outside the stomp distance is not in anyone's hit list (aimAtFloor stays false), so this
            // would be a whiff that leaves the character standing over a zombie
            throw new ApiException(409, "too_far_to_stomp", "zombie " + target.zombieId + " is knocked down "
                    + Round.two(distance) + " tiles away; a stomp lands closer than " + STOMP_DISTANCE
                    + " tiles, walk one step in", withPlacement(placement, player, target));
        }

        Session session = new Session(target, target.zombieId, requested, shove, player.getZombieKills(), reach);
        press(session, player);
        return session;
    }

    /** HTTP thread: waits for the swing to resolve, re-pressing while the refusal is transient (hit-stun). */
    public static Map<String, Object> await(Session session) throws Exception {
        long deadline = session.startedMs + TOTAL_TIMEOUT_MS;
        Read last = null;
        while (System.currentTimeMillis() < deadline) {
            Thread.sleep(POLL_MS);
            Read read = GameThread.call(() -> read(session));
            last = read;
            if (read.attackType() != null) {
                session.attackType = read.attackType();
            }
            if (read.attacking()) {
                session.sawSwing = true;
            }
            if (read.stomping()) {
                session.sawStomp = true;
            }
            if (read.shoving()) {
                session.sawShove = true;
            }
            if (session.sawSwing && !read.attacking()) {
                break;
            }
            if (!session.sawSwing && System.currentTimeMillis() - session.lastPressMs >= REPRESS_AFTER_MS
                    && session.attempts < MAX_PRESSES) {
                GameThread.call(() -> {
                    press(session, IsoPlayer.getInstance());
                    return Boolean.TRUE;
                });
            }
        }
        if (last == null) {
            throw new ApiException(504, "attack_timeout", "the game did not answer during the swing");
        }
        if (!session.sawSwing) {
            Map<String, Object> detail = new LinkedHashMap<>();
            if (session.refusalFlags != null) {
                detail.putAll(session.refusalFlags);
            }
            detail.put("reason", session.refusal == null ? "unknown" : session.refusal);
            detail.put("attempts", session.attempts);
            detail.put("reach", Round.two(session.reach));
            detail.put("distance", Round.two(last.distance()));
            if (session.placement != null) {
                // the target moved out of the swing before a press could land: a reach refusal, not a game-side one
                detail.put("placement", session.placement);
                throw new ApiException(409, "target_out_of_reach",
                        session.refusal == null ? "the target left the swing" : session.refusal, detail);
            }
            throw new ApiException(409, "attack_refused",
                    "the game refused the attack: " + (session.refusal == null ? "unknown" : session.refusal), detail);
        }
        return Json.obj(
                "accepted", true,
                "mode", label(session, last),
                "intended", session.mode,
                "targetId", session.targetId,
                "targetAlive", last.alive(),
                "targetKnockedDown", last.knockedDown(),
                "distance", Round.two(last.distance()),
                "reach", Round.two(session.reach),
                "hitTarget", session.hitTarget,
                "hitCount", session.hitCount,
                "attempts", session.attempts,
                "zombieKills", last.kills(),
                "kills", last.kills() - session.killsBefore);
    }

    /** Main thread. One press: refuse locally when a game-side gate is shut, otherwise press and read the hit list back. */
    private static void press(Session session, IsoPlayer player) {
        session.attempts++;
        session.lastPressMs = System.currentTimeMillis();
        String blocked = blocker(player, session.shove);
        Map<String, Object> placement = null;
        if (blocked == null) {
            // the hit list is built from the forward direction at press time, and both the zombie and the character move
            // between presses (a shove's knock-back, a bite's stagger), so the facing is renewed on every press
            face(player, session.target);
            placement = placement(player, session.target,
                    Squares.distance(player, session.target.getX(), session.target.getY()), session.reach);
            blocked = (String) placement.get("blockedBy");
        }
        if (blocked != null) {
            if ("arc".equals(blocked)) {
                // setForwardDirection only points the logical forward vector; the swing's cone is measured against
                // getLookAngleRadians(), the model's own angle, which the animation player turns toward over the next
                // few frames. So the press waits for the model instead of swinging beside the zombie.
                session.refusal = "turning";
            } else {
                session.refusal = blocked;
            }
            session.placement = placement;
            session.refusalFlags = flags(player, session.target, session.reach);
            return;
        }
        player.setDoShove(session.shove);
        session.placement = null;
        player.pressedAttack();
        ArrayList<HitInfo> hits = player.getHitInfoList();
        if (hits != null && !hits.isEmpty()) {
            session.hitCount = Math.max(session.hitCount, hits.size());
            for (HitInfo hit : hits) {
                if (hit != null && hit.getObject() != null && hit.getObject() == session.target) {
                    session.hitTarget = true;
                }
            }
        }
        if (player.isAttackStarted() || player.isAttacking() || (hits != null && !hits.isEmpty())) {
            session.sawSwing = true;
        }
        if (player.isDoStomp()) {
            session.sawStomp = true;
        } else if (player.isDoShove()) {
            session.sawShove = true;
        }
        session.refusal = null;
        session.refusalFlags = null;
    }

    /**
     * The early returns of {@code CombatManager.pressedAttack} in the order they are checked. {@code swing_in_progress},
     * {@code hit_reaction} and {@code fishing} clear by themselves (they are retried); the others need a different action
     * first.
     */
    private static String blocker(IsoPlayer player, boolean shove) {
        if (player.isAttackStarted()) {
            return "swing_in_progress";
        }
        if (player.isCurrentState(PlayerHitReactionState.instance())) {
            return "hit_reaction";
        }
        if (player.isCurrentState(FishingState.instance())) {
            return "fishing";
        }
        if (!player.canPerformHandToHandCombat()) {
            return "hand_to_hand_blocked";
        }
        if (!shove && !player.isWeaponReady()) {
            return "weapon_not_ready";
        }
        return null;
    }

    /** Main thread. Everything the game looks at between the press and the swing, for a refusal or a whiff to explain. */
    private static Map<String, Object> flags(IsoPlayer player, IsoZombie target, double reach) {
        State state = player.getStateMachine() == null ? null : player.getStateMachine().getCurrent();
        Map<String, Object> detail = new LinkedHashMap<>();
        detail.put("weaponReady", player.isWeaponReady());
        detail.put("doShove", player.isDoShove());
        detail.put("handToHand", player.canPerformHandToHandCombat());
        detail.put("bannedAttacking", player.isBannedAttacking());
        detail.put("isAiming", player.isAiming());
        detail.put("isSneaking", player.isSneaking());
        detail.put("isSitOnGround", player.isSitOnGround());
        detail.put("attackStarted", player.isAttackStarted());
        detail.put("attackType", player.getAttackType() == null ? null : player.getAttackType().toString());
        detail.put("hitReaction", player.isCurrentState(PlayerHitReactionState.instance()));
        detail.put("stateName", state == null ? null : state.getName());
        detail.put("currentActions", TimedActions.describeQueue(player));
        detail.put("reach", Round.two(reach));
        detail.put("distance", Round.two(Squares.distance(player, target.getX(), target.getY())));
        return detail;
    }

    /** Placement of the target relative to the current swing: reach, facing cone, line of sight. */
    private static Map<String, Object> placement(IsoPlayer player, IsoZombie target, double distance, double reach) {
        float dot = Zombies.facingDot(player, target);
        float minDot = Zombies.minFacingDot(player, target);
        String blocked = Zombies.meleeBlock(player, target);
        if (blocked == null && dot < minDot) {
            blocked = "arc";
        }
        Map<String, Object> placement = new LinkedHashMap<>();
        placement.put("blockedBy", blocked);
        placement.put("distance", Round.two(distance));
        placement.put("reach", Round.two(reach));
        placement.put("dot", Round.two(dot));
        placement.put("minDot", Round.two(minDot));
        placement.put("knockedDown", target.isKnockedDown());
        placement.put("stompDistance", STOMP_DISTANCE);
        return placement;
    }

    private static Map<String, Object> withPlacement(Map<String, Object> placement, IsoPlayer player,
                                                     IsoZombie target) {
        Map<String, Object> detail = new LinkedHashMap<>(placement);
        detail.putAll(flags(player, target, ((Number) placement.get("reach")).doubleValue()));
        return detail;
    }

    /** Main thread. */
    private static Read read(Session session) {
        IsoPlayer player = IsoPlayer.getInstance();
        AttackType type = player.getAttackType();
        IsoZombie target = session.target;
        boolean attacking = player.isAttacking() || player.isAttackStarted();
        boolean stomping = attacking && player.isDoStomp();
        return new Read(attacking,
                attacking && player.isDoShove() && !stomping,
                type == null || type == AttackType.NONE ? null : type,
                stomping,
                !target.isDead(),
                target.isKnockedDown(),
                Squares.distance(player, target.getX(), target.getY()),
                player.getZombieKills());
    }

    private static String label(Session session, Read last) {
        if (session.sawStomp || session.attackType == AttackType.STOMP) {
            return "stomp";
        }
        // a bare-handed swing reports AttackType.NONE whatever happens, so the game's own shove flag is what says
        // "shove": with the bare hands in hand the swing is a shove even when the caller asked for auto
        if (session.sawShove) {
            return "shove";
        }
        if (session.attackType != null && session.attackType != AttackType.NONE) {
            return "melee";
        }
        return session.shove ? "shove" : "melee";
    }

    /**
     * Points the character at the zombie. {@code setForwardDirection} only sets the logical forward vector; the swing's
     * cone is measured against {@code getLookAngleRadians()} — the animation player's own body angle plus its twist and
     * any head-look offset — and that angle does <b>not</b> follow the forward vector while the character stands still
     * (it only turns while walking). A press that relied on {@code setForwardDirection} alone therefore swung beside the
     * zombie (measured dots between −0.7 and +0.4 on 2026-11-29), so the body angle is snapped to the target as well and
     * the head-look offset is dropped for the press.
     */
    private static void face(IsoPlayer player, IsoZombie target) {
        double dx = target.getX() - player.getX();
        double dy = target.getY() - player.getY();
        double length = Math.hypot(dx, dy);
        if (length > 0) {
            player.setForwardDirection((float) (dx / length), (float) (dy / length));
        }
        AnimationPlayer animation = player.hasAnimationPlayer() ? player.getAnimationPlayer() : null;
        if (animation != null && length > 0) {
            float angle = (float) Math.atan2(dy, dx);
            animation.setAngle(angle);
            animation.setTargetAngle(angle);
        }
        player.setHeadLookAround(false);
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
