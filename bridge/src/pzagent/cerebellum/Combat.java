package pzagent.cerebellum;

import zombie.ai.states.PlayerHitReactionState;
import zombie.characters.BodyDamage.BodyPart;
import zombie.characters.CharacterStat;
import zombie.characters.IsoPlayer;
import zombie.characters.IsoZombie;
import zombie.inventory.InventoryItem;
import zombie.inventory.types.HandWeapon;
import zombie.iso.IsoCell;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoWorld;
import zombie.iso.Vector2;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * The 60 Hz melee brain. One instance, one state machine, four stances that differ only in positioning policy:
 * clear_pocket (kite + stand on the downed + harvest), lure_to_fence (pin vaulting zombies), hold_doorway (stay on a doorway
 * square and take them one by one) and peel_retreat (disengage). Everything per frame is arithmetic on preallocated arrays.
 *
 * <p>Short-horizon prediction (0.2-0.4 s, linear extrapolation of each zombie's smoothed velocity) drives four decisions:
 * (1) a swing or stomp locks the feet for ~0.35 s, so it is vetoed when a second standing zombie is predicted to reach bite
 * range inside that window; (2) the swing is released early by closing-speed x wind-up so the hit frame lands as the zombie
 * enters reach; (3) a fence vaulter is pre-positioned against before it starts the vault; (4) retreat candidates look 5 tiles
 * ahead so the arc never walks into a dead end.
 */
final class Combat {
    // ---- stances ----
    static final int POCKET = 0;
    static final int LURE = 1;
    static final int HOLD = 2;
    static final int PEEL = 3;

    // ---- phases (trace) ----
    static final int P_IDLE = 0;
    static final int P_HOLD = 1;
    static final int P_ENGAGE = 2;
    static final int P_RETREAT = 3;
    static final int P_SUPPRESS = 4;
    static final int P_FINISH = 5;
    static final int P_PEEL = 6;
    static final int P_POSITION = 7;
    static final int P_PIN = 8;

    // ---- trace flags ----
    static final int F_AIM = 1;
    static final int F_MELEE = 2;
    static final int F_ATTACK = 4;
    static final int F_FLOOR = 8;
    static final int F_MOVE = 16;
    static final int F_SWINGING = 32;
    static final int F_STEPPED = 64;
    static final int F_VETO = 128;
    static final int F_RETREAT = 256;
    static final int F_SUPPRESS = 512;
    static final int F_SNAP = 1024;
    static final int F_FUSED = 2048;
    static final int F_CLIMB = 4096;
    static final int F_CAN = 8192;
    static final int F_LEAD = 16384;

    private static final String[] PHASES = {"idle", "hold", "engage", "retreat", "suppress", "finish", "peel", "position", "pin"};
    private static final int CANDIDATES = 24;
    private static final int LOOK_STEPS = 5;

    // ---- tunables (params of the intent override them) ----
    float engageRange = 9f;
    float boneOffset = 0.2f;
    float swingMargin = 0.08f;
    float windupWeapon = 0.22f;
    float windupShove = 0.14f;
    float lockWeapon = 0.62f;
    float lockShove = 0.52f;
    float biteRadius = 0.95f;
    float leadMax = 0.25f;
    float shoveBelow = 0.95f;
    float staminaFloor = 0.15f;
    int maxEngaged = 3;
    boolean useWeapon = true;
    boolean predict = true;
    float dangerGap = 1.15f;
    float finishSafe = 3.5f;
    float standDist = 0.85f;
    /**
     * While a fight is stalled (see {@link ProgressWatch}) a weapon blow at a standing zombie is struck from this close (zombie centre, tiles) or
     * nearer. Measured on B42.22.2 with a crowbar (reach 1.25): a blow that lands at 1.04-1.06 tiles takes 0.10-0.14 health off and leaves the
     * zombie in a 3 s hit reaction that holds it at the edge of reach, one that lands at 0.64 takes 1.4, a floor blow at 0.77 takes 1.8. The
     * normal window (opens at 1.37 for a crowbar) is left alone outside a stall: narrowing it for good made multi-zombie fights slower
     * (3 of 3 clear_pocket orders vs three zombies: 0 kills in 17-26 s, against 3 kills in 28-59 s with the old window).
     */
    float strikeDist = 0.85f;
    float flank = 0.0f;
    float peelDistance = 25f;
    float holdLeash = 1.6f;
    boolean degraded;

    // ---- stance state ----
    int stance = POCKET;
    private float anchorX;
    private float anchorY;
    private boolean hasAnchor;
    private int fenceOwnerX;
    private int fenceOwnerY;
    private boolean fenceNorth;
    private boolean fenceStandS1;
    private float standX;
    private float standY;
    private boolean standValid;
    private float peelDirX;
    private float peelDirY;
    private boolean peelHasDir;
    private float peelStartX;
    private float peelStartY;
    private float peelPrevX;
    private float peelPrevY;
    private float peelPathTravelled;
    private float calmSince;

    // ---- peel_retreat: self-defence, the way out of a building, the going-nowhere watch ----
    /** The close fight a trapped retreat turns into lasts this long before the way out is tried again. */
    static final int BRAWL_FRAMES = 360;
    private final SpinWatch spin = new SpinWatch();
    private boolean exitActive;
    private int exitFails;
    private long exitRetryFrame;
    private int guardAimFrames;
    private float brawlCalm;
    private float brawlClear;
    private int suppressFrames;
    private long harvestHoldUntil;
    boolean brawl;
    private long brawlUntilFrame;
    int guardShoves;
    /** gen 14: frames in which a guard shove waited for the pace (a zombie behind, the way open) instead of stopping the legs. */
    int guardPaced;
    private long lastGuardShoveFrame = -1000;
    private long breakoutUntilFrame;
    int breakouts;
    /** The named direction is shut right now and the retreat is leaning on the best open sector instead. */
    private boolean peelDeflected;
    private boolean peelDeflectNoted;
    int deflections;
    boolean closeDoors = true;
    int exitRoutes;
    int trapped;
    int harvestOverrides;

    // ---- the no-progress guard (soak-v2-final: 45 s and 30 s of swings, no kill) ----
    private final ProgressWatch watch = new ProgressWatch();
    /** After a first stalled window the fallen are finished first, a standing target is closed in on and shoved, until this frame. */
    private long groundFirstUntil;
    int stalls;
    private boolean bleedingNow;
    private float calmRef;
    /** A crawler is struck by a floor blow from this close. */
    private static final float CRAWLER_STRIKE = 0.95f;
    /** Set while a retreat (a peel or a fuse) picks its direction: the packs farther out count too. */
    private boolean crowdAvoid;
    // ---- per-order state ----
    boolean fused;
    String fuseReason = "";
    int phase;
    int targetId = -1;
    int killsAtStart;
    int bleedAtStart;
    float healthAtStart;
    private long lastPressFrame = -100;
    private int lastPressKind;
    private int aimHeldFrames;
    private long lastRetreatEvalFrame = -100;
    private final float[] retreat = new float[2];
    private float retreatQuality = 1f;
    private boolean retreatBlocked;
    private long retreatBlockedSinceFrame = -1;
    private float moveDirX;
    private float moveDirY;
    private float lastHp;
    private float damageMark;
    private long fenceSeenFrame = -1;
    private int fenceSeenId = -1;
    private float lastEndurance = 1f;
    private long pinnedUntilFrame = -1;
    private long retreatProbeFrame = -1;
    private float retreatProbeX;
    private float retreatProbeY;
    int pinnedEvents;
    int lineUpFrames;

    // ---- weapon cache ----
    private HandWeapon weapon;
    private boolean bare;
    private float reachW;
    private float reachS;
    private float minRangeW;
    private float minDotW;
    private float minDotS;

    // ---- stats ----
    int swings;
    int shoves;
    int chops;
    int stomps;
    int hits;
    int predVeto;
    int predBackoff;
    int leadFires;
    int pins;
    int retreatFrames;
    int steppedOnFrames;
    int snaps;
    int damageEvents;
    int bleedEvents;
    int fenceOutcomeLunge;
    int fenceOutcomeOther;
    private long probeUntilFrame = -1;
    private int probeTargetId = -1;
    private boolean probeWasProne;
    private int probeKills;

    // ---- scratch ----
    private final Vector2 scratchVec = new Vector2();
    private final float[] candX = new float[CANDIDATES];
    private final float[] candY = new float[CANDIDATES];
    private final int[] candSteps = new int[CANDIDATES];
    private final float[] candSector = new float[CANDIDATES];
    private final float[] candCrowd = new float[CANDIDATES];

    Combat() {
        for (int i = 0; i < CANDIDATES; i++) {
            double a = Math.PI * 2.0 * i / CANDIDATES;
            candX[i] = (float) Math.cos(a);
            candY[i] = (float) Math.sin(a);
        }
    }

    // ------------------------------------------------------------------------------------------------------

    void configure(Intent in, IsoPlayer player) {
        Map<String, Object> p = in.params;
        Map<String, Object> a = in.anchor;
        engageRange = (float) Intent.num(p, "engageRange", 9);
        boneOffset = (float) Intent.num(p, "boneOffset", 0.2);
        swingMargin = (float) Intent.num(p, "swingMargin", 0.08);
        windupWeapon = (float) Intent.num(p, "windupWeapon", 0.22);
        windupShove = (float) Intent.num(p, "windupShove", 0.14);
        lockWeapon = (float) Intent.num(p, "lockWeapon", 0.62);
        lockShove = (float) Intent.num(p, "lockShove", 0.52);
        biteRadius = (float) Intent.num(p, "biteRadius", 0.95);
        leadMax = (float) Intent.num(p, "leadMax", 0.25);
        shoveBelow = (float) Intent.num(p, "shoveBelow", 0.95);
        staminaFloor = (float) Intent.num(p, "staminaFloor", 0.15);
        maxEngaged = (int) Intent.num(p, "maxEngaged", 3);
        useWeapon = Intent.flag(p, "useWeapon", true);
        predict = Intent.flag(p, "predict", true);
        dangerGap = (float) Intent.num(p, "dangerGap", 1.15);
        finishSafe = (float) Intent.num(p, "finishSafe", 3.5);
        standDist = (float) Intent.num(p, "standDist", 0.85);
        strikeDist = (float) Intent.num(p, "strikeDist", 0.85);
        flank = (float) Intent.num(p, "flank", 0.0);
        peelDistance = (float) Intent.num(p, "distance", 25);
        holdLeash = (float) Intent.num(p, "leash", 1.6);
        switch (in.stance) {
            case Intent.LURE_TO_FENCE -> stance = LURE;
            case Intent.HOLD_DOORWAY -> stance = HOLD;
            case Intent.PEEL_RETREAT -> stance = PEEL;
            default -> stance = POCKET;
        }
        hasAnchor = Intent.has(a, "x") && Intent.has(a, "y");
        anchorX = (float) Intent.num(a, "x", player.getX());
        anchorY = (float) Intent.num(a, "y", player.getY());
        if (hasAnchor && (stance == HOLD)) {
            anchorX = (float) Math.floor(anchorX) + 0.5f;
            anchorY = (float) Math.floor(anchorY) + 0.5f;
        }
        fenceOwnerX = (int) Math.floor(anchorX);
        fenceOwnerY = (int) Math.floor(anchorY);
        fenceNorth = !"W".equalsIgnoreCase(Intent.text(a, "side", "N"));
        String standSide = Intent.text(a, "stand", "");
        standValid = false;
        if (stance == LURE && hasAnchor) {
            // S1 = the owner square's side (south of an N edge / east of a W edge), S2 = the opposite side
            if (standSide.isEmpty() || standSide.equalsIgnoreCase("auto")) {
                float lineCoord = fenceNorth ? fenceOwnerY : fenceOwnerX;
                float pCoord = fenceNorth ? player.getY() : player.getX();
                fenceStandS1 = pCoord >= lineCoord;
            } else {
                fenceStandS1 = standSide.equalsIgnoreCase("S1") || standSide.equalsIgnoreCase("S")
                        || standSide.equalsIgnoreCase("E");
                if (fenceNorth && standSide.equalsIgnoreCase("N")) {
                    fenceStandS1 = false;
                }
                if (!fenceNorth && standSide.equalsIgnoreCase("W")) {
                    fenceStandS1 = false;
                }
            }
            float sign = fenceStandS1 ? 1f : -1f;
            if (fenceNorth) {
                standX = fenceOwnerX + 0.5f + flank;
                standY = fenceOwnerY + sign * standDist;
            } else {
                standX = fenceOwnerX + sign * standDist;
                standY = fenceOwnerY + 0.5f + flank;
            }
            standValid = true;
        }
        peelHasDir = false;
        if (stance == PEEL) {
            Object dirParam = p.get("dir") != null ? p.get("dir") : a.get("dir");
            if (dirParam != null) {
                double deg = Navigator.headingDegrees(String.valueOf(dirParam));
                peelDirX = (float) Math.cos(Math.toRadians(deg));
                peelDirY = (float) Math.sin(Math.toRadians(deg));
                peelHasDir = true;
            }
            peelStartX = player.getX();
            peelStartY = player.getY();
            peelPrevX = peelStartX;
            peelPrevY = peelStartY;
            peelPathTravelled = 0f;
        }
        fused = false;
        fuseReason = "";
        phase = P_IDLE;
        targetId = -1;
        killsAtStart = player.getZombieKills();
        bleedAtStart = bleedingParts(player);
        healthAtStart = player.getBodyDamage().getOverallBodyHealth();
        lastHp = healthAtStart;
        damageMark = healthAtStart;
        swings = 0;
        shoves = 0;
        chops = 0;
        stomps = 0;
        hits = 0;
        predVeto = 0;
        predBackoff = 0;
        leadFires = 0;
        pins = 0;
        retreatFrames = 0;
        steppedOnFrames = 0;
        snaps = 0;
        damageEvents = 0;
        bleedEvents = 0;
        fenceOutcomeLunge = 0;
        fenceOutcomeOther = 0;
        moveDirX = 0f;
        moveDirY = 0f;
        lastPressFrame = -100;
        aimHeldFrames = 0;
        retreatBlocked = false;
        retreatBlockedSinceFrame = -1;
        calmSince = 0f;
        pinnedUntilFrame = -1;
        retreatProbeFrame = -1;
        pinnedEvents = 0;
        lineUpFrames = 0;
        spin.reset();
        exitActive = false;
        exitFails = 0;
        exitRetryFrame = 0;
        guardAimFrames = 0;
        brawl = false;
        brawlUntilFrame = 0;
        brawlCalm = 0f;
        brawlClear = 0f;
        suppressFrames = 0;
        harvestHoldUntil = 0;
        guardShoves = 0;
        guardPaced = 0;
        lastGuardShoveFrame = -1000;
        breakoutUntilFrame = 0;
        breakouts = 0;
        peelDeflected = false;
        peelDeflectNoted = false;
        deflections = 0;
        closeDoors = Intent.flag(p, "autoCloseDoors", true);
        exitRoutes = 0;
        trapped = 0;
        harvestOverrides = 0;
        watch.reset();
        groundFirstUntil = 0;
        stalls = 0;
        bleedingNow = bleedAtStart > 0;
        calmRef = 0f;
        peelDone = false;
    }

    static int bleedingParts(IsoPlayer player) {
        ArrayList<BodyPart> parts = player.getBodyDamage().getBodyParts();
        int count = 0;
        for (int i = 0, n = parts.size(); i < n; i++) {
            BodyPart part = parts.get(i);
            if (part.bleeding() || part.bitten() || part.deepWounded()) {
                count++;
            }
        }
        return count;
    }

    private void refreshWeapon(IsoPlayer p) {
        InventoryItem primary = p.getPrimaryHandItem();
        bare = !(primary instanceof HandWeapon) || ((HandWeapon) primary).isRanged();
        weapon = bare ? p.bareHands : (HandWeapon) primary;
        reachW = weapon.getMaxRange(p) * weapon.getRangeMod(p);
        minRangeW = bare ? 0f : weapon.getMinRange();
        minDotW = weapon.getMinAngle();
        HandWeapon hands = p.bareHands;
        reachS = hands.getMaxRange(p) * hands.getRangeMod(p);
        minDotS = hands.getMinAngle();
    }

    // ------------------------------------------------------------------------------------------------------
    // per-frame
    // ------------------------------------------------------------------------------------------------------

    /** Returns the trace flag bits for this frame. */
    int step(Cerebellum brain, IsoPlayer p, Hand h, Threats t, long nowNs, long frame, Telemetry tel, float dt) {
        refreshWeapon(p);
        int flags = 0;
        float px = p.getX();
        float py = p.getY();
        h.clear();

        // vitals ---------------------------------------------------------------------------------------------
        float hp = p.getBodyDamage().getOverallBodyHealth();
        if (frame % 6 == 0) {
            lastEndurance = p.getStats().get(CharacterStat.ENDURANCE);
            int bleeding = bleedingParts(p);
            bleedingNow = bleeding > 0;
            if (bleeding > bleedAtStart) {
                bleedEvents++;
                bleedAtStart = bleeding;
                tel.event(frame, "bleed_new", "bleeding/bitten parts now " + bleeding);
                fuse(tel, frame, "bleeding");
            }
        }
        // one event per half a point lost (a bleeding character used to write one per frame and push every other event out of the ring)
        if (hp < damageMark - 0.5f) {
            damageEvents++;
            tel.event(frame, "damage", "health " + round2(damageMark) + " -> " + round2(hp));
            damageMark = hp;
        } else if (hp > damageMark) {
            damageMark = hp;
        }
        lastHp = hp;
        if (!fused && lastEndurance < staminaFloor && t.standingCount > 0) {
            fuse(tel, frame, "stamina");
        }
        if (!fused && stance != PEEL && t.standingCount > 0 && maxEngaged > 0) {
            int near = 0;
            for (int i = 0; i < t.n; i++) {
                if (!t.prone[i] && t.dist[i] < 5f) {
                    near++;
                }
            }
            if (near > maxEngaged) {
                fuse(tel, frame, "too_many:" + near);
            }
        }

        // hit-reaction stun: the engine ignores input, so only keep the aim up
        boolean stunned = p.isCurrentState(PlayerHitReactionState.instance());

        if (brawl && frame > brawlUntilFrame) {
            brawl = false;
            spin.reset();
            exitFails = 0;
            tel.event(frame, "brawl_end", "close defence over: back to the way out");
        }
        crowdAvoid = stance == PEEL || fused;
        if ((stance == PEEL || fused) && !brawl) {
            phase = P_PEEL;
            flags |= peel(brain, p, h, t, nowNs, frame, tel);
            probe(p, t, frame);
            return flags | (fused ? F_FUSED : 0);
        }
        if (brawl) {
            // a trapped retreat fights its way clear; it is over (as a peel) once nothing stands within 8 tiles for a moment
            boolean calmNow = t.standingCount == 0 || t.nearestStanding > 8f;
            brawlCalm = calmNow ? brawlCalm + dt : 0f;
            brawlClear = Tactics.wayClear(t.liveCount, t.nearestLive) ? brawlClear + dt : 0f;
            if (stance == PEEL && brawlCalm > 1.5f) {
                tel.event(frame, "peeled", "close defence won: nothing standing within 8 tiles for 1.5 s");
                peelDone = true;
            } else if (brawlClear > 0.4f && frame > brawlUntilFrame - BRAWL_FRAMES + 60) {
                // the zombies on the character are down or off it: out through the door while they get up
                brawl = false;
                spin.reset();
                exitFails = 0;
                tel.event(frame, "brawl_end", "room made (nothing live within " + Tactics.BRAWL_CLEAR + " tiles): back to the way out");
            }
        }

        // target selection ------------------------------------------------------------------------------------
        int standIdx = t.nearestStandingIdx;
        if (standIdx >= 0 && t.dist[standIdx] > engageRange) {
            standIdx = -1;
        }
        // keep the previous target unless something else is clearly nearer
        if (standIdx >= 0 && targetId >= 0) {
            int prev = t.indexOfId(targetId);
            if (prev >= 0 && !t.prone[prev] && t.dist[prev] < t.dist[standIdx] + 0.35f && t.dist[prev] <= engageRange) {
                standIdx = prev;
            }
        }
        int proneIdx = t.nearestProneIdx;
        if (proneIdx >= 0 && t.dist[proneIdx] > 4.5f) {
            proneIdx = -1;
        }
        // The fallen come first when nothing standing is a live threat (soak-v2: 104 s on a downed zombie, never swung, because a
        // zombie standing still five tiles off was "the target"), and after SUPPRESS_CAP_FRAMES of standing on one without a
        // blow they come first unless something standing is already inside arm's reach.
        if (Tactics.suppressExpired(suppressFrames, t.nearestLive)) {
            harvestHoldUntil = frame + 90;
            suppressFrames = 0;
            tel.event(frame, "harvest_override", "stood on a fallen zombie for " + Tactics.SUPPRESS_CAP_FRAMES / 60 + " s+ with nothing live within " + Tactics.SUPPRESS_REACH + " tiles: finishing it");
        }
        boolean suppressTimedOut = frame <= harvestHoldUntil && t.nearestLive > Tactics.SUPPRESS_REACH;
        // the no-progress guard: a first stalled window turns the fight round (fallen first, close in, shove), a second one reports it
        boolean groundFirst = frame <= groundFirstUntil;
        boolean allStunned = Tactics.liveAllStunned(t.liveCount, t.liveReelingCount, t.nearestLive);
        if (Tactics.harvestFirst(standIdx >= 0, proneIdx >= 0, t.liveCount, suppressTimedOut || (groundFirst && t.nearestLive >= Tactics.REEL_SAFE), allStunned)) {
            standIdx = -1;
            harvestOverrides++;
        }
        boolean engaged = standIdx >= 0 || proneIdx >= 0;
        int stall = watch.update(frame, !fused && (t.liveCount > 0 || t.proneNear > 0), p.getZombieKills(), t.healthSum, t.n);
        if (stall == 1) {
            stalls++;
            groundFirstUntil = frame + ProgressWatch.WINDOW_FRAMES;
            tel.event(frame, "no_progress", ProgressWatch.WINDOW_FRAMES / 60 + " s of fighting took nothing off the pocket (no kill, under " + ProgressWatch.MIN_DAMAGE
                    + " health off): the fallen first, closing in on the standing, shoves; " + t.liveCount + " live, " + t.proneNear + " fallen, health "
                    + round2(t.healthSum));
        } else if (stall >= 2) {
            stalls++;
            tel.event(frame, "no_progress", 2 * ProgressWatch.WINDOW_FRAMES / 60 + " s without progress: reporting it instead of swinging on (" + t.liveCount + " live, " + t.proneNear
                    + " fallen, health " + round2(t.healthSum) + ")");
            fuse(tel, frame, "no_progress");
        }
        boolean attackReady = !stunned && attackReady(p);
        if (attackReady) {
            flags |= F_CAN;
        }
        if (p.isAttackStarted()) {
            flags |= F_SWINGING;
        }

        // lure positioning ---------------------------------------------------------------------------------------
        if (stance == LURE) {
            int climber = -1;
            for (int i = 0; i < t.n; i++) {
                if (t.climbing[i]) {
                    climber = i;
                    break;
                }
            }
            if (climber >= 0) {
                flags |= F_CLIMB;
                flags |= lureClimber(brain, p, h, t, climber, attackReady, nowNs, frame, tel);
                probe(p, t, frame);
                aimHeldFrames = h.aim ? aimHeldFrames + 1 : 0;
                return flags;
            }
            if (standValid && standIdx < 0 && proneIdx < 0) {
                phase = P_POSITION;
                flags |= goStand(brain, p, h, t, standIdx, nowNs, frame, tel);
                return flags;
            }
            if (standValid && standIdx >= 0 && onFarSide(t, standIdx, px, py)) {
                // a vaulter-to-be: face it, keep the stand point, never swing across the fence
                phase = P_POSITION;
                flags |= goStand(brain, p, h, t, standIdx, nowNs, frame, tel);
                preFence(t, standIdx, frame, tel);
                return flags;
            }
        }

        // hold_doorway: go back to the frame square when nothing is close ------------------------------------------
        if (stance == HOLD && hasAnchor && (standIdx < 0 || t.dist[standIdx] > 3.5f)) {
            float d = (float) Math.hypot(anchorX - px, anchorY - py);
            if (d > 0.4f) {
                phase = P_POSITION;
                if (d > 2.5f || !brain.nav.active()) {
                    if (!brain.nav.active() && d > 0.4f) {
                        brain.nav.beginPoint(p, anchorX, anchorY, false, nowNs);
                    }
                    brain.nav.step(p, h, t, nowNs, tel, frame);
                } else {
                    steer(h, anchorX - px, anchorY - py, 0.4f);
                }
                if (standIdx < 0 && proneIdx < 0) {
                    return flags | (h.move ? F_MOVE : 0);
                }
            }
        }

        if (!engaged) {
            phase = P_IDLE;
            targetId = -1;
            aimHeldFrames = 0;
            probe(p, t, frame);
            return flags;
        }

        // aim up whenever something is in the pocket
        h.aim = true;
        aimHeldFrames++;
        flags |= F_AIM;

        // a retreat that does not move the character (wall, fence corner, bodies in the way) must not turn into a standstill:
        // while pinned the prediction veto is off and the hands do the work
        if (phase == P_RETREAT) {
            if (retreatProbeFrame < 0) {
                retreatProbeFrame = frame;
                retreatProbeX = px;
                retreatProbeY = py;
            } else if (frame - retreatProbeFrame >= 20) {
                if (Math.hypot(px - retreatProbeX, py - retreatProbeY) < 0.12) {
                    if (frame > pinnedUntilFrame) {
                        pinnedEvents++;
                        tel.event(frame, "pinned", "retreat made no progress for 0.33 s: prediction veto off for 1 s");
                    }
                    pinnedUntilFrame = frame + 60;
                }
                retreatProbeFrame = frame;
                retreatProbeX = px;
                retreatProbeY = py;
            }
        } else {
            retreatProbeFrame = -1;
        }
        boolean pinned = frame <= pinnedUntilFrame;
        boolean pressed = false;
        float wantMoveX = 0f;
        float wantMoveY = 0f;
        boolean wantMove = false;
        float aimX = px;
        float aimY = py;
        boolean vetoed = false;
        boolean leadUsed = false;

        if (standIdx >= 0) {
            int ti = standIdx;
            targetId = t.id[ti];
            float zx = t.x[ti];
            float zy = t.y[ti];
            float d = t.dist[ti];
            aimX = zx;
            aimY = zy;
            float de = d - boneOffset;
            float closing = closing(t, ti, px, py);
            // (a zombie stuck in its hit reaction at the edge of reach takes 0.05-0.3 per blow, but the blows build on each other: 0.05, 0.1, 0.17,
            // ... 1.4 and a knockdown after about eleven. Skipping them was tried and made the fights slower: the blows are kept, the fallen
            // ones are only finished meanwhile when every live zombie is stunned)
            boolean reelingTarget = t.reeling[ti];
            // after a stalled window the weapon gives way to the shove (it knocks the zombie down, where a floor blow can finish it)
            boolean wantShove = bare || !useWeapon || d < shoveBelow || de < minRangeW || (groundFirst && !reelingTarget && d < 0.95f);
            float windup = wantShove ? windupShove : windupWeapon;
            float lead = predict ? Math.min(leadMax, Math.max(0f, closing * windup)) : 0f;
            float reach = wantShove ? reachS : reachW;
            boolean inWindow = de - lead <= reach - swingMargin;
            boolean rawWindow = de <= reach - swingMargin;
            if (!wantShove && groundFirst) {
                // a stalled fight swings from close range only (the edge of reach is a graze)
                inWindow = inWindow && d - lead <= strikeDist;
                rawWindow = rawWindow && d <= strikeDist;
            }
            // a crawler lies on the floor: a standing-height swing passes over it, only the floor channel (the stomp swing) reaches it,
            // and only from about arm's length (it bites from 1.5 tiles: IsoZombie.CRAWLER_DAMAGE_RANGE)
            boolean floorTarget = t.crawling[ti] && !bare && useWeapon;
            if (floorTarget) {
                wantShove = false;
                inWindow = d <= CRAWLER_STRIKE;
                rawWindow = inWindow;
                h.manualFloorAtk = d < 1.6f;
                if (h.manualFloorAtk) {
                    flags |= F_FLOOR;
                }
            }
            if (inWindow && attackReady) {
                // face first: the cone is measured against the animation angle, not the logical forward vector
                float dot = p.getDotWithForwardDirection(zx, zy);
                float minDot = (wantShove ? minDotS : minDotW) + 0.12f;
                if (dot < minDot) {
                    snap(p, zx - px, zy - py);
                    snaps++;
                    flags |= F_SNAP;
                }
                boolean mayStepNow = stance != HOLD || !hasAnchor || Math.hypot(px - anchorX, py - anchorY) < holdLeash;
                boolean danger = false;
                // (a trapped retreat fighting its way clear stands and strikes: no step-back vetoes, nowhere to step to)
                if (predict && !pinned && !brawl && mayStepNow && d >= biteRadius + 0.2f) {
                    // a veto only helps when there is somewhere to go and room to go there: otherwise strike first
                    danger = dangerAfter(t, ti, px, py, wantShove ? lockShove : lockWeapon);
                    if (danger) {
                        retreatDir(p, t, frame, px, py, false);
                        if (retreatBlocked || retreatQuality < 0.35f) {
                            danger = false;
                        }
                    }
                }
                if (!danger) {
                    pressed = true;
                    if (wantShove) {
                        h.melee = true;
                    } else {
                        h.attack = true;
                    }
                    leadUsed = !rawWindow;
                    if (leadUsed) {
                        leadFires++;
                    }
                    registerPress(p, wantShove ? 1 : 2, ti, t, frame);
                } else {
                    vetoed = true;
                    predVeto++;
                    // an instant shove beats a locked swing when the target itself is in shove reach
                    if (!wantShove && de - lead <= reachS - swingMargin
                            && (pinned || !dangerAfter(t, ti, px, py, lockShove))) {
                        predBackoff++;
                        pressed = true;
                        h.melee = true;
                        registerPress(p, 1, ti, t, frame);
                    } else {
                        predBackoff++;
                    }
                }
            }
            if (!pressed) {
                // positioning: step on a downed zombie, or back off when it is too close and the hands are busy
                boolean tooClose = d < dangerGap && !brawl;
                // a doorway holder may give ground, but only within a short leash of its frame square
                boolean mayStep = stance != HOLD || !hasAnchor || Math.hypot(px - anchorX, py - anchorY) < holdLeash;
                // zombies converging from different sides: back off along the open side so they string out into a line
                boolean lineUp = predict && !pinned && stance == POCKET && d < 3.4f && wideSpread(t, px, py);
                if (lineUp && !tooClose) {
                    lineUpFrames++;
                }
                if ((tooClose || vetoed || lineUp) && mayStep) {
                    phase = P_RETREAT;
                    retreatDir(p, t, frame, px, py, false);
                    if (!retreatBlocked) {
                        wantMove = true;
                        wantMoveX = retreat[0];
                        wantMoveY = retreat[1];
                        retreatFrames++;
                        flags |= F_RETREAT;
                    } else if (retreatBlockedSinceFrame < 0) {
                        retreatBlockedSinceFrame = frame;
                    }
                    if (retreatBlocked && frame - retreatBlockedSinceFrame > 30 && d < 1.5f) {
                        fuse(tel, frame, "retreat_blocked");
                    }
                } else if (proneIdx >= 0 && t.dist[proneIdx] < 2.4f) {
                    phase = P_SUPPRESS;
                    flags |= F_SUPPRESS;
                    if (stance != HOLD && !t.steppedOn[proneIdx] && t.dist[proneIdx] > 0.18f
                            && !towards(px, py, t.x[proneIdx], t.y[proneIdx], zx, zy, d)) {
                        wantMove = true;
                        wantMoveX = t.x[proneIdx] - px;
                        wantMoveY = t.y[proneIdx] - py;
                    }
                    if (t.steppedOn[proneIdx]) {
                        steppedOnFrames++;
                    }
                } else {
                    phase = P_HOLD;
                    if ((groundFirst || floorTarget) && !reelingTarget && d > (floorTarget ? CRAWLER_STRIKE : strikeDist + 0.05f) && d < 3.0f && stance != HOLD) {
                        // a stalled fight swings at the very edge of reach (1.2 tiles with a crowbar), and a crawler wants a floor blow from
                        // arm's length: close in first
                        phase = P_ENGAGE;
                        wantMove = true;
                        wantMoveX = zx - px;
                        wantMoveY = zy - py;
                    }
                    // too boxed in to stand and wait: drift to open ground while the zombie is still far
                    if (stance == POCKET && d > 2.8f && frame - lastRetreatEvalFrame >= 0) {
                        retreatDir(p, t, frame, px, py, true);
                        if (retreatQuality < 0.45f && !retreatBlocked) {
                            wantMove = true;
                            wantMoveX = retreat[0];
                            wantMoveY = retreat[1];
                        }
                    }
                }
            } else {
                phase = P_ENGAGE;
            }
        } else if (proneIdx >= 0) {
            // nothing standing in the pocket: harvest
            int gi = proneIdx;
            targetId = t.id[gi];
            aimX = t.x[gi];
            aimY = t.y[gi];
            float d = t.dist[gi];
            boolean safe = t.liveCount == 0 || t.nearestLive > finishSafe || suppressTimedOut || allStunned
                    || (groundFirst && t.nearestLive >= Tactics.REEL_SAFE);
            if (predict && safe && t.liveCount > 0 && !suppressTimedOut) {
                safe = !dangerAfter(t, -1, px, py, lockWeapon + 0.6f);
            }
            boolean chop = !bare && useWeapon;
            float strikeDist = chop ? Math.max(0.5f, Math.min(reachW - 0.25f, 0.85f)) : 0.5f;
            h.manualFloorAtk = chop && d < 1.6f;
            if (h.manualFloorAtk) {
                flags |= F_FLOOR;
            }
            if (safe || d < 0.9f && t.liveCount == 0) {
                phase = P_FINISH;
                if (d > strikeDist) {
                    wantMove = true;
                    wantMoveX = t.x[gi] - px;
                    wantMoveY = t.y[gi] - py;
                } else if (attackReady) {
                    float dot = p.getDotWithForwardDirection(t.x[gi], t.y[gi]);
                    if (dot < 0.4f) {
                        snap(p, t.x[gi] - px, t.y[gi] - py);
                        snaps++;
                        flags |= F_SNAP;
                    }
                    if (chop) {
                        h.attack = true;
                        registerPress(p, 3, gi, t, frame);
                    } else {
                        h.melee = true;
                        registerPress(p, 4, gi, t, frame);
                    }
                    pressed = true;
                }
            } else {
                phase = P_SUPPRESS;
                flags |= F_SUPPRESS;
                if (!t.steppedOn[gi] && d > 0.18f) {
                    wantMove = true;
                    wantMoveX = t.x[gi] - px;
                    wantMoveY = t.y[gi] - py;
                }
                if (t.steppedOn[gi]) {
                    steppedOnFrames++;
                }
            }
        }

        // movement smoothing: a continuous heading, not a flicker between candidates
        if (wantMove) {
            float len = (float) Math.sqrt(wantMoveX * wantMoveX + wantMoveY * wantMoveY);
            if (len > 1e-4f) {
                wantMoveX /= len;
                wantMoveY /= len;
                if (moveDirX == 0f && moveDirY == 0f) {
                    moveDirX = wantMoveX;
                    moveDirY = wantMoveY;
                } else {
                    moveDirX = moveDirX * 0.65f + wantMoveX * 0.35f;
                    moveDirY = moveDirY * 0.65f + wantMoveY * 0.35f;
                }
                h.setWorldMove(moveDirX, moveDirY);
                flags |= F_MOVE;
            }
        } else {
            moveDirX = 0f;
            moveDirY = 0f;
        }
        if (h.melee) {
            flags |= F_MELEE;
        }
        if (h.attack) {
            flags |= F_ATTACK;
        }
        if (vetoed) {
            flags |= F_VETO;
        }
        if (leadUsed) {
            flags |= F_LEAD;
        }
        if (standIdx >= 0 && t.steppedOn[standIdx]) {
            flags |= F_STEPPED;
        } else if (proneIdx >= 0 && t.steppedOn[proneIdx]) {
            flags |= F_STEPPED;
        }
        brain.aimAt(aimX, aimY);
        // standing on a fallen zombie without a blow: counted so the harvest can take over (see suppressTimedOut)
        suppressFrames = phase == P_SUPPRESS && !pressed ? suppressFrames + 1 : 0;
        probe(p, t, frame);
        return flags;
    }

    // ------------------------------------------------------------------------------------------------------
    // helpers
    // ------------------------------------------------------------------------------------------------------

    private boolean attackReady(IsoPlayer p) {
        return !p.isAttackStarted() && p.getMeleeDelay() <= 0f && p.getRecoilDelay() <= 0f && !p.isBannedAttacking()
                && aimHeldFrames >= 2;
    }

    /** Do the standing zombies within 4.5 tiles come from directions more than 75 degrees apart? */
    private static boolean wideSpread(Threats t, float px, float py) {
        float minA = 10f;
        float maxA = -10f;
        float refX = 0f;
        float refY = 0f;
        int count = 0;
        for (int i = 0; i < t.n; i++) {
            if (t.prone[i] || t.dist[i] > 4.5f) {
                continue;
            }
            float dx = t.x[i] - px;
            float dy = t.y[i] - py;
            if (count == 0) {
                refX = dx;
                refY = dy;
            }
            // signed angle to the first zombie
            float ang = (float) Math.atan2(refX * dy - refY * dx, refX * dx + refY * dy);
            minA = Math.min(minA, ang);
            maxA = Math.max(maxA, ang);
            count++;
        }
        return count >= 2 && (maxA - minA) > 1.31f;
    }

    private static float closing(Threats t, int i, float px, float py) {
        float rx = t.x[i] - px;
        float ry = t.y[i] - py;
        float len = (float) Math.sqrt(rx * rx + ry * ry);
        if (len < 1e-3f) {
            return 0f;
        }
        return -(t.vx[i] * rx + t.vy[i] * ry) / len;
    }

    /** Linear extrapolation of every other standing zombie over the foot-lock window: does anyone reach bite range? */
    private boolean dangerAfter(Threats t, int exclude, float px, float py, float lockSec) {
        float half = lockSec * 0.5f;
        for (int j = 0; j < t.n; j++) {
            if (j == exclude || t.prone[j]) {
                continue;
            }
            if (t.dist[j] > 6f) {
                continue;
            }
            // a zombie that is about to attack lunges faster than its walk: allow 30 % more travel inside 3 tiles
            float boost = t.dist[j] < 3f ? 1.2f : 1f;
            float vxj = t.vx[j] * boost;
            float vyj = t.vy[j] * boost;
            float x1 = t.x[j] + vxj * half - px;
            float y1 = t.y[j] + vyj * half - py;
            float x2 = t.x[j] + vxj * lockSec - px;
            float y2 = t.y[j] + vyj * lockSec - py;
            float x0 = t.x[j] + vxj * half * 0.5f - px;
            float y0 = t.y[j] + vyj * half * 0.5f - py;
            float r2 = biteRadius * biteRadius;
            if (x1 * x1 + y1 * y1 < r2 || x2 * x2 + y2 * y2 < r2 || x0 * x0 + y0 * y0 < r2) {
                return true;
            }
        }
        return false;
    }

    /** Is walking to the prone zombie also walking into the standing target? */
    private static boolean towards(float px, float py, float gx, float gy, float zx, float zy, float zDist) {
        if (zDist > 3.2f) {
            return false;
        }
        float ax = gx - px;
        float ay = gy - py;
        float bx = zx - px;
        float by = zy - py;
        float la = (float) Math.sqrt(ax * ax + ay * ay);
        float lb = (float) Math.sqrt(bx * bx + by * by);
        if (la < 1e-3f || lb < 1e-3f) {
            return false;
        }
        return (ax * bx + ay * by) / (la * lb) > 0.75f;
    }

    private void snap(IsoPlayer p, float dx, float dy) {
        float len = (float) Math.sqrt(dx * dx + dy * dy);
        if (len > 1e-4f) {
            p.setTargetAndCurrentDirection(dx / len, dy / len);
        }
    }

    private void steer(Hand h, float dx, float dy, float stopDist) {
        float len = (float) Math.sqrt(dx * dx + dy * dy);
        if (len > stopDist) {
            h.setWorldMove(dx, dy);
        }
    }

    private void registerPress(IsoPlayer p, int kind, int idx, Threats t, long frame) {
        lastPressFrame = frame;
        lastPressKind = kind;
        switch (kind) {
            case 1 -> shoves++;
            case 2 -> swings++;
            case 3 -> chops++;
            default -> stomps++;
        }
        probeTargetId = t.id[idx];
        probeWasProne = t.prone[idx];
        probeKills = p.getZombieKills();
        probeUntilFrame = frame + 50;
    }

    /** Did the last press change the target (knocked down, staggered or dead)? Counted once per press. */
    private void probe(IsoPlayer p, Threats t, long frame) {
        if (probeTargetId < 0 || frame < lastPressFrame + 12) {
            return;
        }
        if (frame > probeUntilFrame) {
            probeTargetId = -1;
            return;
        }
        int i = t.indexOfId(probeTargetId);
        boolean changed;
        if (i < 0) {
            changed = p.getZombieKills() > probeKills;
        } else {
            IsoZombie z = t.zombie[i];
            String reaction = z.getHitReaction();
            changed = (!probeWasProne && t.prone[i]) || z.isStaggerBack() || (reaction != null && !reaction.isEmpty());
        }
        if (changed) {
            hits++;
            probeTargetId = -1;
        }
    }

    private void fuse(Telemetry tel, long frame, String why) {
        if (fused) {
            return;
        }
        fused = true;
        fuseReason = why;
        tel.event(frame, "fuse", why + " -> disengaging");
    }

    private static float round2(float v) {
        return Math.round(v * 100f) / 100f;
    }

    // ------------------------------------------------------------------------------------------------------
    // retreat direction with look-ahead
    // ------------------------------------------------------------------------------------------------------

    private void retreatDir(IsoPlayer p, Threats t, long frame, float px, float py, boolean quietOnly) {
        if (frame - lastRetreatEvalFrame < (degraded ? 6 : 3) && !quietOnly) {
            return;
        }
        if (frame - lastRetreatEvalFrame < 3) {
            return;
        }
        lastRetreatEvalFrame = frame;
        // repulsion from predicted positions 0.4 s ahead
        float ax = 0f;
        float ay = 0f;
        for (int i = 0; i < t.n; i++) {
            if (t.prone[i] || t.dist[i] > 7f) {
                continue;
            }
            float zx = t.x[i] + (predict ? t.vx[i] * 0.4f : 0f);
            float zy = t.y[i] + (predict ? t.vy[i] * 0.4f : 0f);
            float dx = px - zx;
            float dy = py - zy;
            float d2 = dx * dx + dy * dy + 0.2f;
            ax += dx / d2;
            ay += dy / d2;
        }
        float alen = (float) Math.sqrt(ax * ax + ay * ay);
        if (alen > 1e-4f) {
            ax /= alen;
            ay /= alen;
        } else if (peelHasDir) {
            ax = peelDirX;
            ay = peelDirY;
        }
        IsoCell cell = IsoWorld.instance.currentCell;
        int z = (int) Math.floor(p.getZ());
        IsoGridSquare origin = p.getCurrentSquare();
        // pass 1: what each of the 24 directions looks like (open steps ahead, the weight of the standing zombies in it)
        for (int c = 0; c < CANDIDATES; c++) {
            float dx = candX[c];
            float dy = candY[c];
            int steps = 0;
            IsoGridSquare cur = origin;
            for (int k = 1; k <= LOOK_STEPS && cur != null; k++) {
                int sx = (int) Math.floor(px + dx * k * 0.9f);
                int sy = (int) Math.floor(py + dy * k * 0.9f);
                if (sx == cur.getX() && sy == cur.getY()) {
                    steps++;
                    continue;
                }
                IsoGridSquare next = cell.getGridSquare(sx, sy, z);
                if (next == null || !stepOpen(cur, next, p)) {
                    break;
                }
                cur = next;
                steps++;
            }
            candSteps[c] = steps;
            float sector = 0f;
            float crowd = 0f;
            for (int i = 0; i < t.n; i++) {
                if (t.prone[i]) {
                    continue;
                }
                float rx = t.x[i] - px;
                float ry = t.y[i] - py;
                float rl = (float) Math.sqrt(rx * rx + ry * ry) + 1e-3f;
                float cosA = (rx * dx + ry * dy) / rl;
                if (rl <= 6f) {
                    if (cosA > 0.7f) {
                        sector += cosA / (rl + 0.5f);
                    }
                } else if (crowdAvoid && rl <= 15f && cosA > 0.5f) {
                    // soak-v2-final gen 31: the retreat ran into the next pack. Zombies standing 6-15 tiles ahead in this direction
                    // weigh heavily (a pack of four straight ahead outweighs every other term), so the retreat picks open ground
                    crowd += cosA * (1f - (rl - 6f) / 12f);
                }
            }
            candSector[c] = sector;
            candCrowd[c] = crowd;
        }
        // gen 14: a direction the order names (peel_retreat dir) is a lean, not a rule: while it is shut (wall or fence within three
        // steps, a zombie standing in it) the lean is dropped and the best open sector wins, whichever way it lies
        peelDeflected = false;
        if (peelHasDir) {
            int dirCand = (int) Math.round(Math.atan2(peelDirY, peelDirX) / (Math.PI * 2.0 / CANDIDATES));
            dirCand = ((dirCand % CANDIDATES) + CANDIDATES) % CANDIDATES;
            peelDeflected = !Tactics.peelDirOpen(candSteps[dirCand], candSector[dirCand]);
        }
        float bestScore = -1e9f;
        int best = -1;
        float bestOpen = 0f;
        for (int c = 0; c < CANDIDATES; c++) {
            int steps = candSteps[c];
            if (steps < 2) {
                continue;
            }
            float dx = candX[c];
            float dy = candY[c];
            float away = dx * ax + dy * ay;
            float openness = steps / (float) LOOK_STEPS;
            float inertia = (moveDirX != 0f || moveDirY != 0f) ? (dx * moveDirX + dy * moveDirY) : 0f;
            float peelBias = peelHasDir && !peelDeflected ? (dx * peelDirX + dy * peelDirY) : 0f;
            float score = 1.6f * away + 1.2f * openness - 1.4f * candSector[c] - 1.8f * candCrowd[c] + 0.25f * inertia + 0.9f * peelBias;
            if (score > bestScore) {
                bestScore = score;
                best = c;
                bestOpen = openness;
            }
        }
        if (best < 0) {
            retreatBlocked = true;
            retreatQuality = 0f;
        } else {
            retreatBlocked = false;
            retreatBlockedSinceFrame = -1;
            retreat[0] = candX[best];
            retreat[1] = candY[best];
            retreatQuality = bestOpen;
        }
    }

    /** One look-ahead step: orthogonal neighbours need an open edge, diagonal ones two open edges via a free corner. */
    private boolean stepOpen(IsoGridSquare a, IsoGridSquare b, IsoPlayer p) {
        int dx = b.getX() - a.getX();
        int dy = b.getY() - a.getY();
        if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
            return false;
        }
        if (dx == 0 || dy == 0) {
            return Edges.classify(a, b, p) == Edges.OPEN;
        }
        IsoCell cell = IsoWorld.instance.currentCell;
        IsoGridSquare s1 = cell.getGridSquare(a.getX() + dx, a.getY(), a.getZ());
        IsoGridSquare s2 = cell.getGridSquare(a.getX(), a.getY() + dy, a.getZ());
        return s1 != null && s2 != null && Edges.classify(a, s1, p) == Edges.OPEN && Edges.classify(s1, b, p) == Edges.OPEN
                && Edges.classify(a, s2, p) == Edges.OPEN && Edges.classify(s2, b, p) == Edges.OPEN;
    }

    // ------------------------------------------------------------------------------------------------------
    // disengage (peel_retreat and any fuse)
    // ------------------------------------------------------------------------------------------------------

    private int peel(Cerebellum brain, IsoPlayer p, Hand h, Threats t, long nowNs, long frame, Telemetry tel) {
        float px = p.getX();
        float py = p.getY();
        int flags = 0;
        IsoGridSquare own = p.getCurrentSquare();
        boolean indoors = own != null && own.getRoom() != null;
        // Indoors the fallen are not "gone": they get up within seconds, so the way out goes on while any lies within reach
        // Far enough means every reachable zombie, the fallen ones too (they get up within seconds), is farther than the calm distance
        // (6.5 tiles; 7.5 for a bleeding character, who needs the 4-5 s of a dressing; 6 indoors behind walls: soak-v2-final gen 32 was
        // called "peeled" 2 tiles after two zombies went down, then died of the bleeding the retreat was meant to make time for)
        float calmDist = Tactics.peelCalmDistance(bleedingNow, indoors);
        boolean calm = Tactics.peelCalm(t.nearestAny, calmDist);

        // going nowhere (running round a closed room, pushing at a wall with zombies in the way): close defence instead ---------
        float net = spin.record(frame, px, py);
        if (Tactics.trapped(net, calm, t.liveCount, t.nearestLive)
                && Tactics.breakoutFirst(indoors, breakouts, lastEndurance)) {
            // gen 14: the first answer to going nowhere in the open is to run for it (no guard shoves for 2 s), not to stand and swing a
            // weapon that took nothing off the pack: 28 of the last 47 s were that fight, and the watch started over each time
            breakouts++;
            breakoutUntilFrame = frame + Tactics.BREAKOUT_FRAMES;
            tel.event(frame, "breakout", "net movement " + round2(net) + " tiles in " + SpinWatch.SPAN_FRAMES / 60 + " s with " + t.liveCount
                    + " live zombies (nearest " + round2(t.nearestLive) + "): running for it, no shoves for 2 s (#" + breakouts + ")");
            spin.reset();
            guardAimFrames = 0;
        } else if (Tactics.trapped(net, calm, t.liveCount, t.nearestLive)) {
            trapped++;
            tel.event(frame, indoors ? "trapped_indoors" : "trapped", "net movement " + round2(net) + " tiles in "
                    + SpinWatch.SPAN_FRAMES / 60 + " s with " + t.liveCount + " live zombies (nearest " + round2(t.nearestLive)
                    + "): fighting clear instead of circling");
            brawl = true;
            brawlUntilFrame = frame + BRAWL_FRAMES;
            brawlCalm = 0f;
            brawlClear = 0f;
            spin.reset();
            if (exitActive) {
                brain.nav.reset();
                exitActive = false;
            }
            if (indoors) {
                // the thinking layer hears it as a fuse (blocked); the body keeps fighting meanwhile
                fuse(tel, frame, "trapped_indoors");
            }
            guardAimFrames = 0;
            return flags;
        }

        // self-defence: a standing zombie inside bite distance is shoved back before the retreat goes on --------------------
        int gi = guardTarget(t, px, py);
        // gen 14: one shove per 1.25 s of running while the way is open (a zombie behind, nothing ahead); at once when something stands in
        // the way, when there is no way, or in a breakout never unless there is no way at all
        boolean wayBlocked = retreatBlocked || (gi >= 0 && zombieAheadInBite(t, px, py));
        boolean shoveDue = Tactics.guardShoveDue((int) Math.min(100_000L, frame - lastGuardShoveFrame), wayBlocked)
                && (frame >= breakoutUntilFrame || retreatBlocked);
        if (gi >= 0 && !shoveDue) {
            guardPaced++;
        }
        if (gi >= 0 && shoveDue && !p.isCurrentState(PlayerHitReactionState.instance())) {
            if (!p.isAttackStarted() && p.getMeleeDelay() <= 0f && p.getRecoilDelay() <= 0f && !p.isBannedAttacking()
                    && frame - lastPressFrame >= 20) {
                h.aim = true;
                flags |= F_AIM;
                snap(p, t.x[gi] - px, t.y[gi] - py);
                brain.aimAt(t.x[gi], t.y[gi]);
                guardAimFrames++;
                if (guardAimFrames >= 2) {
                    h.melee = true;
                    flags |= F_MELEE;
                    guardShoves++;
                    lastGuardShoveFrame = frame;
                    registerPress(p, 1, gi, t, frame);
                    if (guardShoves <= 3 || guardShoves % 5 == 0) {
                        tel.event(frame, "guard_shove", "zombie " + t.id[gi] + " at " + round2(t.dist[gi]) + " tiles while retreating (#"
                                + guardShoves + ")");
                    }
                }
                return flags;
            }
            // still recovering from the last shove: the feet are the engine's, keep the retreat going below
        } else {
            guardAimFrames = 0;
        }

        // indoors: out through the nearest usable door (or window) instead of orbiting the room ---------------------------
        boolean walking = false;
        if (indoors && !brawl && exitFails < 3 && (exitActive || !calm)) {
            if (!exitActive && frame >= exitRetryFrame) {
                if (brain.nav.beginExit(p, t, nowNs, closeDoors)) {
                    exitActive = true;
                    exitRoutes++;
                    tel.event(frame, "exit_route", "peel_retreat indoors: walking out through the nearest way out");
                } else {
                    exitFails++;
                    exitRetryFrame = frame + 90;
                    tel.event(frame, "no_exit", "no way out of the building: " + brain.nav.reason);
                }
            }
            if (exitActive) {
                brain.nav.step(p, h, t, nowNs, tel, frame);
                if (brain.nav.moving()) {
                    walking = h.move;
                    if (walking) {
                        flags |= F_MOVE | F_RETREAT;
                        retreatFrames++;
                    }
                } else if (!brain.nav.active()) {
                    exitActive = false;
                    if (Navigator.FAILED.equals(brain.nav.status)) {
                        exitFails++;
                        exitRetryFrame = frame + 60;
                        tel.event(frame, "exit_failed", brain.nav.reason);
                    }
                }
            }
        }

        if (!walking) {
            retreatDir(p, t, frame, px, py, false);
            if (peelDeflected && !peelDeflectNoted && deflections < 8) {
                peelDeflectNoted = true;
                deflections++;
                tel.event(frame, "peel_dir_deflected", "the named way (" + Math.round(Math.toDegrees(Math.atan2(peelDirY, peelDirX))) + " deg) is shut by a wall or a zombie: retreating through the best open sector instead");
            } else if (!peelDeflected) {
                peelDeflectNoted = false;
            }
            if (!retreatBlocked) {
                if (moveDirX == 0f && moveDirY == 0f) {
                    moveDirX = retreat[0];
                    moveDirY = retreat[1];
                } else {
                    moveDirX = moveDirX * 0.7f + retreat[0] * 0.3f;
                    moveDirY = moveDirY * 0.7f + retreat[1] * 0.3f;
                }
                h.setWorldMove(moveDirX, moveDirY);
                h.run = lastEndurance > 0.08f;
                flags |= F_MOVE | F_RETREAT;
                retreatFrames++;
            } else if (t.standingCount > 0 && t.nearestStanding < 1.6f && !p.isAttackStarted() && p.getMeleeDelay() <= 0f) {
                // cornered: shove what is on us
                h.aim = true;
                aimHeldFrames++;
                int i = t.nearestStandingIdx;
                snap(p, t.x[i] - px, t.y[i] - py);
                brain.aimAt(t.x[i], t.y[i]);
                h.melee = true;
                flags |= F_AIM | F_MELEE;
            }
        }
        float travelled = (float) Math.hypot(px - peelStartX, py - peelStartY);
        peelPathTravelled += (float) Math.hypot(px - peelPrevX, py - peelPrevY);
        peelPrevX = px;
        peelPrevY = py;
        if (calm) {
            if (calmSince == 0f) {
                calmRef = t.nearestAny;
            }
            // a zombie that keeps coming closer is not a calm: the 1.5 s start over
            calmSince = Tactics.peelApproaching(t.nearestAny, calmRef) ? 0f : calmSince + 1f / 60f;
        } else {
            calmSince = 0f;
        }
        if (stance == PEEL && Tactics.peelFinished(travelled, peelPathTravelled, peelDistance, calmSince, t.n, indoors, t.nearestAny)) {
            h.clear();
            tel.event(frame, "peeled", "travelled " + round2(travelled) + " tiles, calm " + round2(calmSince) + " s");
            peelDone = true;
        } else if (fused && stance != PEEL && calmSince > 2.0f) {
            tel.event(frame, "fuse_cleared", fuseReason + ": no reachable zombie within " + round2(calmDist) + " tiles for 2 s");
            peelDone = true;
        }
        return flags;
    }

    /** Some standing zombie inside bite distance stands in the direction the retreat is heading (no heading yet counts as in the way). */
    private boolean zombieAheadInBite(Threats t, float px, float py) {
        float hx = moveDirX;
        float hy = moveDirY;
        float hl = (float) Math.sqrt(hx * hx + hy * hy);
        if (hl < 1e-3f) {
            hx = retreat[0];
            hy = retreat[1];
            hl = (float) Math.sqrt(hx * hx + hy * hy);
        }
        if (hl < 1e-3f) {
            return true;
        }
        for (int i = 0; i < t.n; i++) {
            if (t.dist[i] > Tactics.GUARD_GAP || t.prone[i]) {
                continue;
            }
            float dot = ((t.x[i] - px) * hx + (t.y[i] - py) * hy) / hl;
            if (Tactics.zombieAhead(dot, t.dist[i])) {
                return true;
            }
        }
        return false;
    }

    /** The nearest standing zombie inside bite distance that can be shoved (not crawling, not vaulting, not already reeling), or -1. */
    private int guardTarget(Threats t, float px, float py) {
        float speed = spin.speed();
        for (int i = 0; i < t.n; i++) {
            if (t.dist[i] > Tactics.GUARD_GAP) {
                return -1;
            }
            if (!Tactics.guardable(t.dist[i], t.prone[i], t.crawling[i], t.climbing[i], t.zombie[i].isStaggerBack())) {
                continue;
            }
            // one trailing behind a character that is running away cannot bite it: no shove, keep running
            float dot = (t.x[i] - px) * spin.segmentX() + (t.y[i] - py) * spin.segmentY();
            if (Tactics.trailing(t.dist[i], dot, speed)) {
                continue;
            }
            return i;
        }
        return -1;
    }
    boolean peelDone;

    // ------------------------------------------------------------------------------------------------------
    // lure_to_fence
    // ------------------------------------------------------------------------------------------------------

    /** Which side of the fence line is the zombie on, compared with the character? */
    private boolean onFarSide(Threats t, int i, float px, float py) {
        float line = fenceNorth ? fenceOwnerY : fenceOwnerX;
        float zc = fenceNorth ? t.y[i] : t.x[i];
        float pc = fenceNorth ? py : px;
        return (zc - line) * (pc - line) < 0f;
    }

    private int goStand(Cerebellum brain, IsoPlayer p, Hand h, Threats t, int standIdx, long nowNs, long frame, Telemetry tel) {
        int flags = 0;
        float px = p.getX();
        float py = p.getY();
        float d = (float) Math.hypot(standX - px, standY - py);
        if (d > 2.0f) {
            if (!brain.nav.active()) {
                brain.nav.beginPoint(p, standX, standY, false, nowNs);
            }
            brain.nav.step(p, h, t, nowNs, tel, frame);
            if (h.move) {
                flags |= F_MOVE;
            }
        } else if (d > 0.12f) {
            h.setWorldMove(standX - px, standY - py);
            if (h.move) {
                flags |= F_MOVE;
            }
        }
        if (standIdx >= 0) {
            h.aim = true;
            aimHeldFrames++;
            flags |= F_AIM;
            brain.aimAt(t.x[standIdx], t.y[standIdx]);
        } else {
            aimHeldFrames = 0;
        }
        return flags;
    }

    /** 0.4-0.6 s warning: a zombie on the far side within lunge distance that is about to vault. */
    private void preFence(Threats t, int i, long frame, Telemetry tel) {
        if (t.dist[i] < 3.9f && fenceSeenId != t.id[i]) {
            fenceSeenId = t.id[i];
            fenceSeenFrame = frame;
            tel.event(frame, "fence_predict", "zombie " + t.id[i] + " at " + round2(t.dist[i]) + " tiles, closing "
                    + round2(-(t.vx[i] * (t.x[i] - standX) + t.vy[i] * (t.y[i] - standY)) / Math.max(0.1f, t.dist[i]))
                    + ": expecting a vault, holding the stand point");
        }
    }

    private int lureClimber(Cerebellum brain, IsoPlayer p, Hand h, Threats t, int ci, boolean ready, long nowNs, long frame, Telemetry tel) {
        int flags = 0;
        float px = p.getX();
        float py = p.getY();
        IsoZombie z = t.zombie[ci];
        phase = P_PIN;
        h.aim = true;
        aimHeldFrames++;
        flags |= F_AIM;
        {
            String outcome = z.getVariableString("ClimbFenceOutcome");
            if (outcome == null || outcome.isEmpty()) {
                outcome = z.getVariableString("ClimbWindowOutcome");
            }
            float lungeX = z.getVariableFloat("FenceLungeX", 0f);
            if (!("seen" + t.id[ci]).equals(lastOutcomeKey)) {
                lastOutcomeKey = "seen" + t.id[ci];
                if ("lunge".equals(outcome)) {
                    fenceOutcomeLunge++;
                } else {
                    fenceOutcomeOther++;
                }
                tel.event(frame, "fence_vault", "zombie " + t.id[ci] + " outcome=" + outcome + " lungeX=" + round2(lungeX)
                        + " dist=" + round2(t.dist[ci]) + " started=" + z.getVariableBoolean("ClimbFenceStarted")
                        + "/" + z.getVariableBoolean("ClimbWindowStarted"));
            }
        }
        float zx = t.x[ci];
        float zy = t.y[ci];
        float d = t.dist[ci];
        float de = d - boneOffset;
        brain.aimAt(zx, zy);
        boolean started = z.getVariableBoolean("ClimbFenceStarted") || z.getVariableBoolean("ClimbWindowStarted");
        boolean flopped = z.getVariableBoolean("ClimbFenceFlopped") || z.getVariableBoolean("ClimbWindowFlopped");
        if (ready && started && !flopped && de <= reachS - swingMargin + 0.15f) {
            float dot = p.getDotWithForwardDirection(zx, zy);
            if (dot < minDotS + 0.12f) {
                snap(p, zx - px, zy - py);
                snaps++;
                flags |= F_SNAP;
            }
            h.melee = true;
            flags |= F_MELEE;
            pins++;
            registerPress(p, 1, ci, t, frame);
            tel.event(frame, "fence_pin", "shove at dist " + round2(d) + " (zombie " + t.id[ci] + ")");
        } else if (!started || d > reachS + 0.5f) {
            // hold the stand point while it winds up
            float dd = (float) Math.hypot(standX - px, standY - py);
            if (dd > 0.15f) {
                h.setWorldMove(standX - px, standY - py);
                flags |= F_MOVE;
            }
        }
        return flags;
    }

    private String lastOutcomeKey = "";

    // ------------------------------------------------------------------------------------------------------

    Map<String, Object> stats() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("stance", stanceName());
        out.put("phase", phase);
        out.put("phaseName", PHASES[Math.max(0, Math.min(PHASES.length - 1, phase))]);
        out.put("fused", fused);
        out.put("fuseReason", fuseReason);
        out.put("swings", swings);
        out.put("shoves", shoves);
        out.put("chops", chops);
        out.put("stomps", stomps);
        out.put("hitsObserved", hits);
        out.put("predictionVetoes", predVeto);
        out.put("predictionBackoffs", predBackoff);
        out.put("leadPreSwings", leadFires);
        out.put("fencePins", pins);
        out.put("fenceLungeVaults", fenceOutcomeLunge);
        out.put("fenceOtherVaults", fenceOutcomeOther);
        out.put("retreatFrames", retreatFrames);
        out.put("steppedOnFrames", steppedOnFrames);
        out.put("facingSnaps", snaps);
        out.put("pinnedEvents", pinnedEvents);
        out.put("lineUpFrames", lineUpFrames);
        out.put("guardShoves", guardShoves);
        out.put("guardShovesPaced", guardPaced);
        out.put("breakouts", breakouts);
        out.put("peelDirDeflections", deflections);
        out.put("exitRoutes", exitRoutes);
        out.put("trapped", trapped);
        out.put("brawl", brawl);
        out.put("harvestOverrideFrames", harvestOverrides);
        out.put("noProgressStalls", stalls);
        out.put("damageEvents", damageEvents);
        out.put("newBleedEvents", bleedEvents);
        out.put("weaponReach", round2(reachW));
        out.put("shoveReach", round2(reachS));
        out.put("bareHanded", bare);
        out.put("targetId", targetId);
        out.put("retreatQuality", round2(retreatQuality));
        return out;
    }

    String stanceName() {
        return switch (stance) {
            case LURE -> Intent.LURE_TO_FENCE;
            case HOLD -> Intent.HOLD_DOORWAY;
            case PEEL -> Intent.PEEL_RETREAT;
            default -> Intent.CLEAR_POCKET;
        };
    }
}
