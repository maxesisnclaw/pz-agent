package pzagent.cerebellum;

/**
 * The no-progress guard of a fight (soak-v2-final 06:53:29 and 07:00:09: 45 s and 30 s of swings, 1,919 and 1,227 swing frames,
 * not one kill). A swing that connects is not progress by itself: a zombie stuck in a hit reaction at the edge of reach is re-stunned
 * by every blow for next to no damage and a knocked-down one gets up again. What counts is what the fight takes off the pocket:
 * a kill, one zombie fewer, or {@link #MIN_DAMAGE} of engine health (about 0.04 per second: the blows of a stun-lock build up from 0.05 to 1.4 over eleven of them, so the bar sits below any fight that is merely slow) off the zombies within work range. No game types.
 */
final class ProgressWatch {
    /** A window without progress lasts this long (8 s at 60 Hz). */
    static final int WINDOW_FRAMES = 480;
    /** Health points the pocket has to lose inside a window to count as progress. */
    static final float MIN_DAMAGE = 0.3f;

    private boolean armed;
    private long markFrame;
    private int markKills;
    private int markCount;
    private float markHealth;
    private int stage;

    void reset() {
        armed = false;
        stage = 0;
    }

    int stage() {
        return stage;
    }

    /**
     * One call per frame of a fight. Returns 0 while all is well, 1 when a first window passed without progress (change the tactic),
     * 2 when the next one did too (report it and stop swinging): each is returned once, on the frame the window ends.
     */
    int update(long frame, boolean engaged, int kills, float healthSum, int count) {
        if (!engaged) {
            armed = false;
            stage = 0;
            return 0;
        }
        if (!armed) {
            arm(frame, kills, healthSum, count);
            return 0;
        }
        boolean progress = kills > markKills || count < markCount || healthSum <= markHealth - MIN_DAMAGE;
        if (progress) {
            arm(frame, kills, healthSum, count);
            stage = 0;
            return 0;
        }
        // zombies that arrived raise the bar they have to be taken down from
        if (healthSum > markHealth) {
            markHealth = healthSum;
        }
        if (count > markCount) {
            markCount = count;
        }
        if (frame - markFrame >= WINDOW_FRAMES) {
            markFrame = frame;
            stage++;
            return stage;
        }
        return 0;
    }

    private void arm(long frame, int kills, float healthSum, int count) {
        armed = true;
        markFrame = frame;
        markKills = kills;
        markHealth = healthSum;
        markCount = count;
    }
}
