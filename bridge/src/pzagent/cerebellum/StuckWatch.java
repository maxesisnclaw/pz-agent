package pzagent.cerebellum;

/**
 * Bridge 0.7.2: the navigator's "the body is not getting anywhere" rules, game-free so they are unit-tested. A window of 0.7 s in which
 * the body moved less than 0.10 tiles is one strike; a strike blacklists the leg and replans; the third strike in a row gives up, so a body
 * against a wall corner loses 2.1 s, not the 5 s of the 0.7.1 rules (2.5 s windows, two strikes). A waypoint that stays the target for
 * 2.5 s (the body moves but orbits) is a stall and counts as a strike too. The navigator restarts the windows while it holds the body
 * itself (a door swinging open, a window climb), and while the engine refuses movement input (hit reaction, getting up, a window worked)
 * for up to 1.5 s: waiting is not a wall. Main thread only.
 */
final class StuckWatch {
    static final long CHECK_NS = 700_000_000L;
    static final float MIN_MOVE = 0.10f;
    static final long STALL_NS = 2_500_000_000L;
    static final int MAX_STRIKES = 3;
    static final long BUSY_HOLD_NS = 1_500_000_000L;

    /** What {@link #check} found. */
    enum Verdict {
        /** Nothing to do (a window still running, or the body moved). */
        OK,
        /** The engine refuses movement input for the moment: the caller restarts its own waypoint clock and waits. */
        HOLD,
        /** One strike, window of {@link #CHECK_NS} without {@link #MIN_MOVE}: blacklist the leg, replan. */
        STUCK,
        /** One strike, waypoint not reached for {@link #STALL_NS}: blacklist the leg, replan. */
        STALL,
        /** {@link #MAX_STRIKES} strikes in a row from stuck windows: give up. */
        GIVE_UP_STUCK,
        /** {@link #MAX_STRIKES} strikes in a row, the last one a stall: give up. */
        GIVE_UP_STALL
    }

    private long checkNs;
    private float lastX;
    private float lastY;
    private int strikes;
    private long busySinceNs;

    /** Windows start over from this moment and place (a plan just ended, or the navigator is holding the body). */
    void restart(long nowNs, float x, float y) {
        checkNs = nowNs;
        lastX = x;
        lastY = y;
        busySinceNs = 0L;
    }

    /** A new order: no strikes carried over. */
    void resetStrikes() {
        strikes = 0;
    }

    int strikes() {
        return strikes;
    }

    /** The time a body that never moves costs before the watch gives up, measured from the end of a plan (3 windows). */
    static long worstCaseNs() {
        return CHECK_NS * MAX_STRIKES;
    }

    /**
     * One look at the body, once per step while it is walking. {@code idxSinceNs} = since when the current waypoint is the target.
     * HOLD leaves the windows restarted (the caller restarts its waypoint clock too); a stall restarts nothing but the caller's clock.
     */
    Verdict check(long nowNs, long idxSinceNs, float x, float y, boolean engineRefuses) {
        if (engineRefuses) {
            if (busySinceNs == 0L) {
                busySinceNs = nowNs;
            }
            if (nowNs - busySinceNs < BUSY_HOLD_NS) {
                checkNs = nowNs;
                lastX = x;
                lastY = y;
                return Verdict.HOLD;
            }
        } else {
            busySinceNs = 0L;
        }
        if (nowNs - idxSinceNs > STALL_NS) {
            strikes++;
            return strikes >= MAX_STRIKES ? Verdict.GIVE_UP_STALL : Verdict.STALL;
        }
        if (nowNs - checkNs < CHECK_NS) {
            return Verdict.OK;
        }
        float moved = (float) Math.hypot(x - lastX, y - lastY);
        checkNs = nowNs;
        lastX = x;
        lastY = y;
        if (moved >= MIN_MOVE) {
            strikes = 0;
            return Verdict.OK;
        }
        strikes++;
        return strikes >= MAX_STRIKES ? Verdict.GIVE_UP_STUCK : Verdict.STUCK;
    }
}
