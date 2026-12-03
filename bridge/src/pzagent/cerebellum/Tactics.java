package pzagent.cerebellum;

/**
 * The yes/no rules behind the combat stances that need no game objects, kept apart so they can be tested without the game
 * (bridge/test.ps1). Every number here is a tunable of the 60 Hz melee brain; the callers pass in what they measured.
 */
final class Tactics {
    private Tactics() { }

    /** Line-of-travel verdicts of {@code LosUtil.lineClear} between the character and a zombie. */
    static final int LOS_OPEN = 0;
    static final int LOS_DOOR = 1;
    static final int LOS_WALL = 2;
    /** A (closed) window between the two: the zombie is seen and in the pocket, but it cannot walk through (the navigation guard ignores it). */
    static final int LOS_WINDOW = 3;

    /** A shut door between the two squares hides a zombie from the pocket only beyond this distance (zombies open doors). */
    static final float DOOR_KEEP = 1.8f;
    /** A standing zombie this close is a live threat whatever it is doing. */
    static final float LIVE_NEAR = 2.2f;
    /** A farther one is live while it closes in faster than this (tiles/s) inside {@link #LIVE_RANGE}. */
    static final float LIVE_CLOSING = 0.2f;
    static final float LIVE_RANGE = 9f;
    /** A fallen zombie within this distance is work for the fight (the harvest ignores farther ones). */
    static final float WORK_RANGE = 4.5f;
    /**
     * Bridge 0.7.10: peel_retreat completion rule. In a small upper-floor room a straight displacement of 3 tiles
     * is unreachable even when zero zombies remain; staying calm with zero reachable threats (or enclosed indoors
     * past PEEL_CALM_SECONDS + 1.5 s) completes cleanly instead of pacing forever. Outdoors, also cap total straight/path
     * displacement at max(1.8 * peelDistance, peelDistance + 12) when no reachable zombie is within 3.0 tiles.
     */
    static boolean peelFinished(float travelled, float pathTravelled, float peelDistance, float calmSince,
            int reachableZombies, boolean indoors, float nearestReachable) {
        if (travelled > peelDistance) {
            return true;
        }
        if (!indoors && Math.max(travelled, pathTravelled) >= Math.max(peelDistance * 1.8f, peelDistance + 12f)
                && nearestReachable > 3.0f) {
            return true;
        }
        if (calmSince > PEEL_CALM_SECONDS && (travelled > 3f || reachableZombies == 0)) {
            return true;
        }
        return indoors && calmSince > PEEL_CALM_SECONDS + 1.5f;
    }

    /** A standing zombie this close (and connected) is shoved before the retreat goes on. */
    static final float GUARD_GAP = 1.15f;
    /** Net movement under this in three seconds with zombies closing in = trapped. */
    static final float TRAPPED_NET = 1.2f;
    /** A zombie within this distance makes the going-nowhere watch count (a live threat, not a distant idle one). */
    static final float TRAPPED_NEAR = 4.0f;
    /** Stood on a fallen zombie this many frames without a blow: the harvest takes over (2.5 s at 60 Hz). */
    static final int SUPPRESS_CAP_FRAMES = 150;
    /** ...unless something standing is already this close. */
    static final float SUPPRESS_REACH = 2.4f;

    /** No open line between the character and the zombie: a solid wall, or a shut door the zombie is not about to open. */
    static boolean walledOff(int los, float dist) {
        return los == LOS_WALL || los == LOS_DOOR && dist >= DOOR_KEEP;
    }

    /** A standing zombie a fight is actually about: inside arm's reach, vaulting, or closing in. */
    static boolean live(boolean standing, float dist, boolean climbing, float closing) {
        return standing && (dist <= LIVE_NEAR || climbing || dist <= LIVE_RANGE && closing >= LIVE_CLOSING);
    }

    /** A character running at least this fast (tiles/s) outpaces a zombie behind it: no shove for one that trails. */
    static final float RUNNING_SPEED = 1.2f;
    /** ...unless it is already this close. */
    static final float TRAILING_CLOSE = 0.8f;

    /** A zombie behind a fast-moving character (dot of its offset with the movement < 0) that is not already on it. */
    static boolean trailing(float dist, float dotWithMovement, float speed) {
        return speed >= RUNNING_SPEED && dist > TRAILING_CLOSE && dotWithMovement < 0f;
    }

    /** A zombie the retreat shoves instead of running from: standing, not crawling, not vaulting, not already reeling, in bite range. */
    static boolean guardable(float dist, boolean prone, boolean crawling, boolean climbing, boolean reeling) {
        return dist <= GUARD_GAP && !prone && !crawling && !climbing && !reeling;
    }

    /** Going nowhere with zombies on the character: the retreat turns into close defence. */
    static boolean trapped(float net, boolean calm, int liveCount, float nearestLive) {
        return net >= 0f && net < TRAPPED_NET && !calm && liveCount > 0 && nearestLive < TRAPPED_NEAR;
    }

    /** Nothing live this close: the close fight of a trapped retreat has made room, the way out is tried again. */
    static final float BRAWL_CLEAR = 2.0f;

    static boolean wayClear(int liveCount, float nearestLive) {
        return liveCount == 0 || nearestLive > BRAWL_CLEAR;
    }

    /** Standing on a fallen zombie for too long with nothing standing within reach. */
    static boolean suppressExpired(int suppressFrames, float nearestLive) {
        return suppressFrames > SUPPRESS_CAP_FRAMES && nearestLive > SUPPRESS_REACH;
    }

    /**
     * The fallen come before the standing when a fallen one is within work range and either nothing standing is a live threat
     * (soak-v2: a zombie standing still five tiles off kept a fight order stepping on a downed one for 104 s without a blow) or
     * the stand-on-it wait ran out with nothing standing inside reach.
     */
    static boolean harvestFirst(boolean hasStanding, boolean hasProne, int liveCount, boolean waitExpired) {
        return hasStanding && hasProne && (liveCount == 0 || waitExpired);
    }

    // ---- soak-v2-final 06:53:29 / 07:00:09: the stun-lock at the edge of reach ----------------------------------------------

    /** A standing zombie in a hit reaction this far off (or farther) cannot bite before it recovers. */
    static final float REEL_SAFE = 1.0f;

    /** Every live zombie is stunned in its hit reaction and out of bite reach: the fallen ones can be finished meanwhile. */
    static boolean liveAllStunned(int liveCount, int liveReeling, float nearestLive) {
        return liveCount > 0 && liveReeling == liveCount && nearestLive >= REEL_SAFE;
    }

    /**
     * {@link #harvestFirst(boolean, boolean, int, boolean)} plus the stunned case. Found live (verify-fixes2, B42.22.2): a zombie
     * 1.26 tiles off stayed in its hit reaction for 10 s and more while every crowbar swing took 0.05-0.3 health off it and
     * kept it stunned; the fallen zombie under the character's feet, which a floor blow takes 0.3-2.5 off, waited the whole time because the
     * standing branch owns the frame.
     */
    static boolean harvestFirst(boolean hasStanding, boolean hasProne, int liveCount, boolean waitExpired, boolean allStunned) {
        return hasStanding && hasProne && (liveCount == 0 || waitExpired || allStunned);
    }

    // ---- peel_retreat: how far is far enough (soak-v2-final gens 31 and 32) ---------------------------------------------------

    /** Every reachable zombie (standing, crawling or fallen: a fallen one gets up) must be farther than this for a retreat to call itself over. */
    static final float PEEL_CALM_DIST = 6.5f;
    /** ...a bleeding character needs the whole window of a dressing (4-5 s): farther. */
    static final float PEEL_CALM_DIST_BLEEDING = 7.5f;
    /** ...unless it is inside a building and no reachable zombie is within this (walls and shut doors already took the rest out). */
    static final float PEEL_CALM_DIST_BLEEDING_INDOORS = 6.0f;
    /** The nearest zombie that comes this much closer than when the calm began starts the calm over. */
    static final float PEEL_CALM_APPROACH = 0.35f;
    /** How long it has to stay that way (seconds). */
    static final float PEEL_CALM_SECONDS = 1.5f;

    static float peelCalmDistance(boolean bleeding, boolean indoors) {
        return bleeding ? (indoors ? PEEL_CALM_DIST_BLEEDING_INDOORS : PEEL_CALM_DIST_BLEEDING) : PEEL_CALM_DIST;
    }

    static boolean peelCalm(float nearestAny, float calmDist) {
        return nearestAny > calmDist;
    }

    static boolean peelApproaching(float nearestAny, float referenceDist) {
        return nearestAny < referenceDist - PEEL_CALM_APPROACH;
    }

    // ---- gen 14 (2026-12-01 15:07-15:08, 27 s of peel_retreat outdoors against four zombies, dead): the retreat that stood still ------------

    /**
     * Between two guard shoves of one retreat the character runs for this long (1.25 s at 60 Hz) unless the way is shut. A zombie that stays
     * within 0.4-1.1 tiles of a character that is not yet moving fast is never "trailing" (see {@link #trailing}), so with four of them on it
     * there was always one to shove: the retreat turned into a chain of shoves, each of which holds the legs for the length of the swing.
     */
    static final int GUARD_PACE_FRAMES = 75;
    /** A zombie in the half-plane this far ahead of the way out (cosine of the angle between them) is in the way, not behind. */
    static final float GUARD_AHEAD_COS = 0.5f;

    /** The shove goes ahead: the pace has run out, or what is on the character blocks the way (or there is no way at all). */
    static boolean guardShoveDue(int framesSinceLastShove, boolean wayBlocked) {
        return wayBlocked || framesSinceLastShove >= GUARD_PACE_FRAMES;
    }

    /** A zombie within bite distance stands in the direction the retreat is heading. */
    static boolean zombieAhead(float dotWithHeading, float dist) {
        return dist > 1e-3f && dotWithHeading / dist >= GUARD_AHEAD_COS;
    }

    /** How long the first breakouts of an outdoor retreat last: pure running, no shoves (2 s). */
    static final int BREAKOUT_FRAMES = 120;
    /** Pure-running breakouts tried per order before a trapped retreat is turned into the close fight. */
    static final int BREAKOUTS_PER_ORDER = 2;

    /** A trapped outdoor retreat first runs for it (guard shoves off) before it stands and fights; indoors it fights at once (walls). */
    static boolean breakoutFirst(boolean indoors, int breakoutsTried, float endurance) {
        return !indoors && breakoutsTried < BREAKOUTS_PER_ORDER && endurance > 0.12f;
    }

    /** The sector scoring counts a named direction (peel_retreat dir) only while it is open: 3+ open look-ahead steps, nothing standing right in it. */
    static final int PEEL_DIR_MIN_STEPS = 3;
    static final float PEEL_DIR_MAX_SECTOR = 0.3f;

    static boolean peelDirOpen(int openSteps, float sectorWeight) {
        return openSteps >= PEEL_DIR_MIN_STEPS && sectorWeight < PEEL_DIR_MAX_SECTOR;
    }
}
