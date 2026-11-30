package pzagent.cerebellum;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Event ring, frame-time histogram and the per-frame trace. Writers are the main thread; readers copy under no lock. */
final class Telemetry {
    // ---------------- events ----------------
    private static final int EVENT_CAP = 512;
    private final long[] evSeq = new long[EVENT_CAP];
    private final long[] evFrame = new long[EVENT_CAP];
    private final long[] evMs = new long[EVENT_CAP];
    private final String[] evType = new String[EVENT_CAP];
    private final String[] evText = new String[EVENT_CAP];
    private volatile long eventSeq;

    /** Rare (never per frame), so String garbage is fine here. */
    synchronized void event(long frame, String type, String text) {
        long seq = eventSeq + 1;
        int slot = (int) (seq % EVENT_CAP);
        evSeq[slot] = seq;
        evFrame[slot] = frame;
        evMs[slot] = System.currentTimeMillis();
        evType[slot] = type;
        evText[slot] = text;
        eventSeq = seq;
        System.out.println("[pz-agent][cerebellum] " + type + " " + text);
    }

    long eventSeq() {
        return eventSeq;
    }

    synchronized List<Object> eventsSince(long since, int limit) {
        List<Object> out = new ArrayList<>();
        long from = Math.max(since + 1, eventSeq - EVENT_CAP + 1);
        for (long seq = from; seq <= eventSeq && out.size() < limit; seq++) {
            int slot = (int) (seq % EVENT_CAP);
            if (evSeq[slot] != seq) {
                continue;
            }
            Map<String, Object> e = new LinkedHashMap<>();
            e.put("seq", seq);
            e.put("frame", evFrame[slot]);
            e.put("atMs", evMs[slot]);
            e.put("type", evType[slot]);
            e.put("text", evText[slot]);
            out.add(e);
        }
        return out;
    }

    // ---------------- frame-time histogram ----------------
    private static final int PERF_CAP = 4096;
    private final long[] frameNs = new long[PERF_CAP];
    private final long[] combatNs = new long[PERF_CAP];
    private final long[] navNs = new long[PERF_CAP];
    private volatile long frames;
    private volatile long slowFrames;
    private volatile long maxNs;
    private volatile long overBudgetRun;

    void recordFrame(long totalNs, long combatSliceNs, long navSliceNs) {
        long n = frames;
        int slot = (int) (n % PERF_CAP);
        frameNs[slot] = totalNs;
        combatNs[slot] = combatSliceNs;
        navNs[slot] = navSliceNs;
        frames = n + 1;
        if (totalNs > maxNs) {
            maxNs = totalNs;
        }
        if (totalNs > 1_000_000L) {
            slowFrames++;
        }
        overBudgetRun = totalNs > 3_000_000L ? overBudgetRun + 1 : 0;
    }

    long overBudgetRun() {
        return overBudgetRun;
    }

    long frames() {
        return frames;
    }

    Map<String, Object> perfJson() {
        long n = Math.min(frames, PERF_CAP);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("frames", frames);
        out.put("window", n);
        out.put("frameUs", stats(frameNs, n));
        out.put("combatUs", stats(combatNs, n));
        out.put("navUs", stats(navNs, n));
        out.put("slowFramesOver1ms", slowFrames);
        out.put("maxUsEver", maxNs / 1000.0);
        return out;
    }

    private static Map<String, Object> stats(long[] ring, long n) {
        Map<String, Object> out = new LinkedHashMap<>();
        if (n == 0) {
            out.put("avg", 0);
            out.put("p50", 0);
            out.put("p99", 0);
            out.put("max", 0);
            return out;
        }
        long[] copy = Arrays.copyOf(ring, (int) n);
        Arrays.sort(copy);
        double sum = 0;
        for (long v : copy) {
            sum += v;
        }
        out.put("avg", round1(sum / n / 1000.0));
        out.put("p50", round1(copy[(int) (n * 0.50)] / 1000.0));
        out.put("p99", round1(copy[(int) Math.min(n - 1, (long) (n * 0.99))] / 1000.0));
        out.put("max", round1(copy[(int) (n - 1)] / 1000.0));
        return out;
    }

    private static double round1(double v) {
        return Math.round(v * 10.0) / 10.0;
    }

    // ---------------- query timings (HTTP endpoints) ----------------
    private final Map<String, double[]> queryMs = new LinkedHashMap<>();

    synchronized void recordQuery(String name, double ms) {
        double[] ring = queryMs.computeIfAbsent(name, k -> new double[130]);
        // ring[0] = count, ring[1..128] = samples, ring[129] = last
        int count = (int) ring[0];
        ring[1 + count % 128] = ms;
        ring[0] = count + 1;
        ring[129] = ms;
    }

    synchronized Map<String, Object> queryJson() {
        Map<String, Object> out = new LinkedHashMap<>();
        for (Map.Entry<String, double[]> entry : queryMs.entrySet()) {
            double[] ring = entry.getValue();
            int count = (int) ring[0];
            int n = Math.min(count, 128);
            double[] copy = Arrays.copyOfRange(ring, 1, 1 + n);
            Arrays.sort(copy);
            double sum = 0;
            for (double v : copy) {
                sum += v;
            }
            Map<String, Object> q = new LinkedHashMap<>();
            q.put("calls", count);
            q.put("lastMs", Math.round(ring[129] * 1000.0) / 1000.0);
            q.put("avgMs", Math.round(sum / Math.max(1, n) * 1000.0) / 1000.0);
            q.put("p99Ms", Math.round(copy[Math.max(0, (int) Math.min(n - 1, (long) (n * 0.99)))] * 1000.0) / 1000.0);
            q.put("maxMs", Math.round(copy[Math.max(0, n - 1)] * 1000.0) / 1000.0);
            out.put(entry.getKey(), q);
        }
        return out;
    }

    // ---------------- per-frame trace ----------------
    static final String[] TRACE_COLS = {
        "frame", "tMs", "px", "py", "fx", "fy", "aimErrDeg", "tgtId", "tgtDist", "tgtDot", "phase", "flags",
        "mvx", "mvy", "nStand", "nProne", "nearStand", "hp", "endu", "kills", "veto", "lead", "wpx", "wpy", "wpIdx", "fwdCos", "pz", "wpz"
    };
    private static final int TRACE_CAP = 9000;
    private final float[][] trace = new float[TRACE_COLS.length][TRACE_CAP];
    private volatile int traceCount;
    private volatile long traceFrameBase;

    float[] traceRow = new float[TRACE_COLS.length];

    void traceCommit() {
        int n = traceCount;
        int slot = n % TRACE_CAP;
        for (int c = 0; c < TRACE_COLS.length; c++) {
            trace[c][slot] = traceRow[c];
        }
        traceCount = n + 1;
    }

    int traceCount() {
        return traceCount;
    }

    Map<String, Object> traceJson(int since, int limit) {
        int count = traceCount;
        int from = Math.max(since, count - TRACE_CAP + 64);
        int to = Math.min(count, from + limit);
        List<Object> rows = new ArrayList<>(Math.max(0, to - from));
        for (int i = from; i < to; i++) {
            int slot = i % TRACE_CAP;
            List<Object> row = new ArrayList<>(TRACE_COLS.length);
            for (int c = 0; c < TRACE_COLS.length; c++) {
                float v = trace[c][slot];
                row.add(Math.abs(v - Math.rint(v)) < 1e-6 ? (Object) (long) v : (Object) Double.valueOf(Math.round(v * 1000.0) / 1000.0));
            }
            rows.add(row);
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("cols", List.of(TRACE_COLS));
        out.put("from", from);
        out.put("next", to);
        out.put("total", count);
        out.put("rows", rows);
        return out;
    }

    long traceFrameBase() {
        return traceFrameBase;
    }
}
