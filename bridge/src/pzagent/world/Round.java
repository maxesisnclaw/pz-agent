package pzagent.world;

public final class Round {
    private Round() { }

    public static double two(double value) {
        return Math.round(value * 100.0) / 100.0;
    }

    /** One decimal: enough for a distance or a coordinate on the overlay, and short enough to read. */
    public static double one(double value) {
        return Math.round(value * 10.0) / 10.0;
    }
}
