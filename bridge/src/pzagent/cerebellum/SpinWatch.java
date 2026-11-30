package pzagent.cerebellum;

/**
 * "Going nowhere" detector for the retreat: positions sampled every {@link #EVERY} frames into a ring covering
 * {@link #SPAN_FRAMES} frames (3 s at 60 Hz); once the ring is full, {@link #record} answers how far the newest sample is from
 * the oldest. A character that runs round a closed room (or pushes at a wall with zombies in the way) moves a lot but nets
 * almost nothing, which is exactly what this measures. No game types, no allocation: plain arithmetic.
 */
final class SpinWatch {
    static final int EVERY = 15;
    static final int SPAN_FRAMES = 180;
    private static final int SLOTS = SPAN_FRAMES / EVERY + 1;

    private final float[] xs = new float[SLOTS];
    private final float[] ys = new float[SLOTS];
    private int head;
    private int count;
    private long lastFrame = Long.MIN_VALUE;
    private float segX;
    private float segY;
    private boolean haveSegment;

    void reset() {
        head = 0;
        count = 0;
        lastFrame = Long.MIN_VALUE;
        segX = 0f;
        segY = 0f;
        haveSegment = false;
    }

    /** Displacement over the last sampling interval (x), 0 until two samples are in. */
    float segmentX() {
        return segX;
    }

    float segmentY() {
        return segY;
    }

    /** Speed over the last sampling interval in tiles per second (60 Hz frames). */
    float speed() {
        return haveSegment ? (float) Math.hypot(segX, segY) * 60f / EVERY : 0f;
    }

    /**
     * Takes a sample when {@link #EVERY} frames have passed since the last one; returns the net displacement over the whole
     * span once enough samples are in the ring, and -1 otherwise (not enough history, or no sample taken this frame).
     */
    float record(long frame, float x, float y) {
        if (lastFrame != Long.MIN_VALUE && frame - lastFrame < EVERY) {
            return -1f;
        }
        lastFrame = frame;
        if (count > 0) {
            int prev = (head + SLOTS - 1) % SLOTS;
            segX = x - xs[prev];
            segY = y - ys[prev];
            haveSegment = true;
        }
        xs[head] = x;
        ys[head] = y;
        head = (head + 1) % SLOTS;
        if (count < SLOTS) {
            count++;
        }
        if (count < SLOTS) {
            return -1f;
        }
        int oldest = head; // the slot about to be overwritten is the oldest one
        return (float) Math.hypot(x - xs[oldest], y - ys[oldest]);
    }
}
