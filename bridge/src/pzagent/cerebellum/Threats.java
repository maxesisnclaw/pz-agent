package pzagent.cerebellum;

import zombie.ai.states.ClimbOverFenceState;
import zombie.ai.states.ClimbThroughWindowState;
import zombie.characters.IsoPlayer;
import zombie.characters.IsoZombie;
import zombie.iso.IsoWorld;

import java.util.ArrayList;

/**
 * Per-frame view of the zombies around the player: nearest-first fixed arrays plus a small velocity tracker keyed by zombie
 * id (smoothed finite differences, so the combat code can extrapolate 0.2-0.4 s ahead). Preallocated, no allocation per frame.
 */
final class Threats {
    static final int MAX = 24;
    private static final int TRACKERS = 96;

    int n;
    final IsoZombie[] zombie = new IsoZombie[MAX];
    final int[] id = new int[MAX];
    final float[] x = new float[MAX];
    final float[] y = new float[MAX];
    final float[] vx = new float[MAX];
    final float[] vy = new float[MAX];
    final float[] dist = new float[MAX];
    /** Knocked down / lying (not crawling). */
    final boolean[] prone = new boolean[MAX];
    final boolean[] crawling = new boolean[MAX];
    /** In ClimbOverFenceState / ClimbThroughWindowState. */
    final boolean[] climbing = new boolean[MAX];
    final boolean[] steppedOn = new boolean[MAX];

    int standingCount;
    int proneCount;
    float nearestStanding = Float.POSITIVE_INFINITY;
    int nearestStandingIdx = -1;
    int nearestProneIdx = -1;

    private final int[] trkId = new int[TRACKERS];
    private final float[] trkX = new float[TRACKERS];
    private final float[] trkY = new float[TRACKERS];
    private final float[] trkVx = new float[TRACKERS];
    private final float[] trkVy = new float[TRACKERS];
    private final long[] trkNs = new long[TRACKERS];
    private final long[] trkSeenFrame = new long[TRACKERS];

    void scan(IsoPlayer player, long nowNs, long frame, float range) {
        n = 0;
        standingCount = 0;
        proneCount = 0;
        nearestStanding = Float.POSITIVE_INFINITY;
        nearestStandingIdx = -1;
        nearestProneIdx = -1;
        if (IsoWorld.instance == null || IsoWorld.instance.currentCell == null) {
            return;
        }
        ArrayList<IsoZombie> list = IsoWorld.instance.currentCell.getZombieList();
        float px = player.getX();
        float py = player.getY();
        float pz = player.getZ();
        float rangeSq = range * range;
        for (int i = 0, size = list.size(); i < size; i++) {
            IsoZombie z = list.get(i);
            if (z == null || z.isDead()) {
                continue;
            }
            if (Math.abs(z.getZ() - pz) >= 0.9f) {
                continue;
            }
            float dx = z.getX() - px;
            float dy = z.getY() - py;
            float d2 = dx * dx + dy * dy;
            if (d2 > rangeSq) {
                continue;
            }
            insert(z, (float) Math.sqrt(d2));
        }
        for (int i = 0; i < n; i++) {
            IsoZombie z = zombie[i];
            id[i] = z.getID();
            x[i] = z.getX();
            y[i] = z.getY();
            track(i, nowNs, frame);
            climbing[i] = z.isCurrentState(ClimbOverFenceState.instance()) || z.isCurrentState(ClimbThroughWindowState.instance());
            crawling[i] = z.isCrawling();
            boolean down = z.isOnFloor() || z.isKnockedDown();
            prone[i] = down && !crawling[i];
            if (prone[i]) {
                proneCount++;
                steppedOn[i] = z.isBeingSteppedOn();
                if (nearestProneIdx < 0) {
                    nearestProneIdx = i;
                }
            } else {
                steppedOn[i] = false;
                standingCount++;
                if (dist[i] < nearestStanding) {
                    nearestStanding = dist[i];
                    nearestStandingIdx = i;
                }
            }
        }
    }

    private void insert(IsoZombie z, float d) {
        int pos = n;
        if (n == MAX) {
            if (d >= dist[MAX - 1]) {
                return;
            }
            pos = MAX - 1;
        } else {
            n++;
        }
        while (pos > 0 && dist[pos - 1] > d) {
            zombie[pos] = zombie[pos - 1];
            dist[pos] = dist[pos - 1];
            pos--;
        }
        zombie[pos] = z;
        dist[pos] = d;
    }

    private void track(int i, long nowNs, long frame) {
        int zid = id[i];
        int slot = -1;
        int oldest = 0;
        for (int t = 0; t < TRACKERS; t++) {
            if (trkId[t] == zid && trkSeenFrame[t] != 0) {
                slot = t;
                break;
            }
            if (trkSeenFrame[t] < trkSeenFrame[oldest]) {
                oldest = t;
            }
        }
        if (slot < 0) {
            slot = oldest;
            trkId[slot] = zid;
            trkX[slot] = x[i];
            trkY[slot] = y[i];
            trkVx[slot] = 0f;
            trkVy[slot] = 0f;
            trkNs[slot] = nowNs;
            trkSeenFrame[slot] = frame;
            vx[i] = 0f;
            vy[i] = 0f;
            return;
        }
        float dt = (nowNs - trkNs[slot]) * 1e-9f;
        if (dt >= 0.004f) {
            if (dt > 0.25f) {
                trkVx[slot] = 0f;
                trkVy[slot] = 0f;
            } else {
                float rawX = (x[i] - trkX[slot]) / dt;
                float rawY = (y[i] - trkY[slot]) / dt;
                trkVx[slot] = trkVx[slot] * 0.7f + rawX * 0.3f;
                trkVy[slot] = trkVy[slot] * 0.7f + rawY * 0.3f;
            }
            trkX[slot] = x[i];
            trkY[slot] = y[i];
            trkNs[slot] = nowNs;
        }
        trkSeenFrame[slot] = frame;
        vx[i] = trkVx[slot];
        vy[i] = trkVy[slot];
    }

    int indexOfId(int zombieId) {
        for (int i = 0; i < n; i++) {
            if (id[i] == zombieId) {
                return i;
            }
        }
        return -1;
    }
}
