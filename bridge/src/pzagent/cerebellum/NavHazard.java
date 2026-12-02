package pzagent.cerebellum;

/**
 * Bridge 0.7.4: what stepping onto one tile costs in blood. A barefoot body that walks over broken glass keeps cutting its
 * feet (the engine's own {@code IsoPlayer.updateFootInjuries}: no shoes, or shoes worn to condition 0, means bare feet), a bush
 * scratches and slows, and neither is worth a scratch when a clean way round exists. Pure arithmetic over the facts the caller
 * reads off the squares ({@code getBrokenGlass() != null}, {@code hasBush()}, {@code HasTree()}), no game types — so the rules
 * are tested game-free in {@code PureLogicTest}.
 *
 * <p>The three answers are the same shape as the rest of the navigator's edge costs: a small number to walk around, a large one
 * to walk through only when there is no other way (an escape), and {@link #INF} for a step that is never taken.
 */
final class NavHazard {
    private NavHazard() { }

    /** A step that is not taken at all (the navigator's own INF). */
    static final float INF = 1e9f;
    /** Broken glass under a bare foot on the way out of a house: only a body with nowhere else to go takes it. */
    static final float GLASS_BAREFOOT_ESCAPE = 40f;
    /** Broken glass under a shod foot: a detour is worth six tiles of walking. */
    static final float GLASS_SHOD = 6f;
    /** A bush on the way out of a house (an escape is too fast to pick around every hedge). */
    static final float BUSH_ESCAPE = 5f;
    /** A bush on an ordinary walk: the road and the grass are worth twelve tiles. */
    static final float BUSH = 12f;

    /**
     * Extra cost of stepping onto a tile.
     *
     * @param brokenGlass the square carries broken glass ({@code IsoGridSquare.getBrokenGlass() != null})
     * @param barefoot    nothing on the feet, or shoes at condition 0 (the engine treats both as bare)
     * @param bush        the square carries a bush ({@code IsoGridSquare.hasBush()})
     * @param escape      the order is a way out of a house (peel_retreat / exit_building): a body that is leaving in a hurry
     *                    takes a cut foot over a bite
     */
    static float tilePenalty(boolean brokenGlass, boolean barefoot, boolean bush, boolean escape) {
        float penalty = 0f;
        if (brokenGlass) {
            if (barefoot) {
                if (!escape) {
                    return INF;
                }
                penalty += GLASS_BAREFOOT_ESCAPE;
            } else {
                penalty += GLASS_SHOD;
            }
        }
        if (bush) {
            penalty += escape ? BUSH_ESCAPE : BUSH;
        }
        return penalty;
    }

    /** Never run (a run through a bush or between trees cuts the body open on the branches). */
    static boolean noRun(boolean inTrees, boolean currentBush, boolean currentTree, boolean nextBush, boolean nextTree) {
        return inTrees || currentBush || currentTree || nextBush || nextTree;
    }
}
