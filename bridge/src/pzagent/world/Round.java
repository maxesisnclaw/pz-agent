package pzagent.world;

public final class Round {
    private Round() { }

    public static double two(double value) {
        return Math.round(value * 100.0) / 100.0;
    }
}
