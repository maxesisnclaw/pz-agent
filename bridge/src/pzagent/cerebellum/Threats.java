package pzagent.cerebellum;

import zombie.ai.states.ClimbOverFenceState;
import zombie.ai.states.ClimbThroughWindowState;
import zombie.ai.states.StaggerBackState;
import zombie.ai.states.ZombieHitReactionState;
import zombie.characters.IsoPlayer;
import zombie.characters.IsoZombie;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoWorld;
import zombie.iso.LosUtil;

import java.util.ArrayList;

/**
 * Per-frame view of the zombies around the player: nearest-first fixed arrays plus a small velocity tracker keyed by zombie
 * id (smoothed finite differences, so the combat code can extrapolate 0.2-0.4 s ahead). Preallocated, no allocation per frame.
 *
 * <p>Only zombies the character can actually be reached by are in the arrays: a zombie with no line through the game's own
 * vision test (a solid wall, a shut door further than {@link Tactics#DOOR_KEEP} away) is counted in {@link #walledCount} and left out,
 * so a zombie pacing on the other side of a wall is not a target, not a threat and not a reason for a fight order to stay
 * open (soak-v2: two orders stood 45 s holding a weapon at a wall). On top of that every standing zombie is classified
 * {@link #live}: close enough to bite at once, or closing in; a zombie that stands still five tiles away is in the pocket
 * but is not a threat that may hold up finishing a fallen one.
 */
final class Threats {
    static final int MAX = 24;
    private static final int TRACKERS = 96;
    private static final byte LOS_OPEN = (byte) Tactics.LOS_OPEN;
    private static final byte LOS_DOOR = (byte) Tactics.LOS_DOOR;
    private static final byte LOS_WALL = (byte) Tactics.LOS_WALL;
    private static final byte LOS_WINDOW = (byte) Tactics.LOS_WINDOW;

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
    /** Standing, and either within {@link Tactics#LIVE_NEAR} or closing in: the zombies a fight is actually about. */
    final boolean[] live = new boolean[MAX];
    /** Standing and in a hit reaction / stagger (stunned where it stands: a blow now only re-stuns it for next to no damage). */
    final boolean[] reeling = new boolean[MAX];
    /** The line to this zombie runs through a window (seen, in the pocket, but it cannot walk through unless it climbs). */
    final boolean[] window = new boolean[MAX];
    private boolean lastWindow;
    /** Engine health of the zombie (the progress meter of a fight: a fight that takes none off anybody is going nowhere). */
    final float[] health = new float[MAX];

    /** Standing zombies the character can be reached by (walled-off ones are not counted). */
    int standingCount;
    int proneCount;
    float nearestStanding = Float.POSITIVE_INFINITY;
    int nearestStandingIdx = -1;
    int nearestProneIdx = -1;
    /** Zombies inside the scan range with no open line to the character (solid wall / shut door), left out of the arrays. */
    int walledCount;
    int liveCount;
    /** Live zombies that are reeling (see {@link #reeling}). */
    int liveReelingCount;
    float nearestLive = Float.POSITIVE_INFINITY;
    int nearestLiveIdx = -1;
    /** Fallen zombies within {@link Tactics#WORK_RANGE}. */
    int proneNear;
    /** Nearest reachable zombie of any kind (standing, crawling or fallen: a fallen one gets up), or +inf. */
    float nearestAny = Float.POSITIVE_INFINITY;
    /** Sum of the engine health of the reachable zombies within {@link Tactics#WORK_RANGE}. */
    float healthSum;
    /** Closing speed (tiles/s) of the fastest-closing standing zombie within 12 tiles (0 when none closes). */
    float maxClosing;

    private final int[] trkId = new int[TRACKERS];
    private final float[] trkX = new float[TRACKERS];
    private final float[] trkY = new float[TRACKERS];
    private final float[] trkVx = new float[TRACKERS];
    private final float[] trkVy = new float[TRACKERS];
    private final long[] trkNs = new long[TRACKERS];
    private final long[] trkSeenFrame = new long[TRACKERS];
    private final byte[] trkLos = new byte[TRACKERS];
    private final long[] trkLosFrame = new long[TRACKERS];
    private float tvx;
    private float tvy;

    void scan(IsoPlayer player, long nowNs, long frame, float range) {
        n = 0;
        standingCount = 0;
        proneCount = 0;
        nearestStanding = Float.POSITIVE_INFINITY;
        nearestStandingIdx = -1;
        nearestProneIdx = -1;
        walledCount = 0;
        liveCount = 0;
        liveReelingCount = 0;
        nearestLive = Float.POSITIVE_INFINITY;
        nearestLiveIdx = -1;
        proneNear = 0;
        nearestAny = Float.POSITIVE_INFINITY;
        healthSum = 0f;
        maxClosing = 0f;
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
        // second pass over the nearest-first list: track every zombie, drop the walled-off ones, compact the rest in place
        int m = 0;
        int count = n;
        for (int i = 0; i < count; i++) {
            IsoZombie z = zombie[i];
            float d = dist[i];
            int zid = z.getID();
            float zx = z.getX();
            float zy = z.getY();
            int slot = track(zid, zx, zy, nowNs, frame);
            if (walledOff(player, z, d, slot, frame)) {
                walledCount++;
                continue;
            }
            window[m] = lastWindow;
            zombie[m] = z;
            dist[m] = d;
            id[m] = zid;
            x[m] = zx;
            y[m] = zy;
            vx[m] = tvx;
            vy[m] = tvy;
            climbing[m] = z.isCurrentState(ClimbOverFenceState.instance()) || z.isCurrentState(ClimbThroughWindowState.instance());
            crawling[m] = z.isCrawling();
            boolean down = z.isOnFloor() || z.isKnockedDown();
            prone[m] = down && !crawling[m];
            live[m] = false;
            reeling[m] = false;
            float hp = z.getHealth();
            health[m] = hp;
            if (d < nearestAny) {
                nearestAny = d;
            }
            if (d <= Tactics.WORK_RANGE) {
                healthSum += hp;
            }
            if (prone[m]) {
                proneCount++;
                steppedOn[m] = z.isBeingSteppedOn();
                if (nearestProneIdx < 0) {
                    nearestProneIdx = m;
                }
                if (d <= Tactics.WORK_RANGE) {
                    proneNear++;
                }
            } else {
                steppedOn[m] = false;
                standingCount++;
                if (d < nearestStanding) {
                    nearestStanding = d;
                    nearestStandingIdx = m;
                }
                float closing = d > 1e-3f ? -(tvx * (zx - px) + tvy * (zy - py)) / d : 0f;
                reeling[m] = !crawling[m] && (z.isStaggerBack() || z.isCurrentState(ZombieHitReactionState.instance())
                        || z.isCurrentState(StaggerBackState.instance()));
                if (d <= 12f && closing > maxClosing) {
                    maxClosing = closing;
                }
                if (Tactics.live(true, d, climbing[m], closing)) {
                    live[m] = true;
                    liveCount++;
                    if (reeling[m]) {
                        liveReelingCount++;
                    }
                    if (d < nearestLive) {
                        nearestLive = d;
                        nearestLiveIdx = m;
                    }
                }
            }
            m++;
        }
        for (int i = m; i < count; i++) {
            zombie[i] = null;
        }
        n = m;
    }

    /** Fallen or live zombies within reach of the harvest / suppress logic (what keeps a clear_pocket order busy). */
    int activeCount() {
        return liveCount + proneNear;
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

    /**
     * No open line between the character and the zombie: a solid wall (or a shut door the zombie is not about to open).
     * The game's own vision test, refreshed every 4 frames per zombie.
     */
    private boolean walledOff(IsoPlayer player, IsoZombie z, float d, int slot, long frame) {
        byte los;
        if (trkLosFrame[slot] != 0 && frame >= trkLosFrame[slot] && frame - trkLosFrame[slot] < 4) {
            los = trkLos[slot];
        } else {
            IsoGridSquare own = player.getCurrentSquare();
            IsoGridSquare theirs = z.getCurrentSquare();
            if (own == null || theirs == null || own == theirs) {
                los = LOS_OPEN;
            } else {
                LosUtil.TestResults result = LosUtil.lineClear(IsoWorld.instance.currentCell, own.getX(), own.getY(), own.getZ(),
                        theirs.getX(), theirs.getY(), theirs.getZ(), false);
                los = result == LosUtil.TestResults.Blocked ? LOS_WALL
                        : result == LosUtil.TestResults.ClearThroughClosedDoor ? LOS_DOOR
                        : result == LosUtil.TestResults.ClearThroughWindow ? LOS_WINDOW : LOS_OPEN;
            }
            trkLos[slot] = los;
            trkLosFrame[slot] = frame;
        }
        lastWindow = los == LOS_WINDOW;
        return Tactics.walledOff(los, d);
    }

    /** Smoothed velocity of the zombie into {@link #tvx}/{@link #tvy}; returns the tracker slot. */
    private int track(int zid, float zx, float zy, long nowNs, long frame) {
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
            trkX[slot] = zx;
            trkY[slot] = zy;
            trkVx[slot] = 0f;
            trkVy[slot] = 0f;
            trkNs[slot] = nowNs;
            trkSeenFrame[slot] = frame;
            trkLosFrame[slot] = 0;
            tvx = 0f;
            tvy = 0f;
            return slot;
        }
        float dt = (nowNs - trkNs[slot]) * 1e-9f;
        if (dt >= 0.004f) {
            if (dt > 0.25f) {
                trkVx[slot] = 0f;
                trkVy[slot] = 0f;
            } else {
                float rawX = (zx - trkX[slot]) / dt;
                float rawY = (zy - trkY[slot]) / dt;
                trkVx[slot] = trkVx[slot] * 0.7f + rawX * 0.3f;
                trkVy[slot] = trkVy[slot] * 0.7f + rawY * 0.3f;
            }
            trkX[slot] = zx;
            trkY[slot] = zy;
            trkNs[slot] = nowNs;
        }
        trkSeenFrame[slot] = frame;
        tvx = trkVx[slot];
        tvy = trkVy[slot];
        return slot;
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
