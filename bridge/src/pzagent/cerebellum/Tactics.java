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

    /** A shut door between the two squares hides a zombie from the pocket only beyond this distance (zombies open doors). */
    static final float DOOR_KEEP = 1.8f;
    /** A standing zombie this close is a live threat whatever it is doing. */
    static final float LIVE_NEAR = 2.2f;
    /** A farther one is live while it closes in faster than this (tiles/s) inside {@link #LIVE_RANGE}. */
    static final float LIVE_CLOSING = 0.2f;
    static final float LIVE_RANGE = 9f;
    /** A fallen zombie within this distance is work for the fight (the harvest ignores farther ones). */
    static final float WORK_RANGE = 4.5f;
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
}
