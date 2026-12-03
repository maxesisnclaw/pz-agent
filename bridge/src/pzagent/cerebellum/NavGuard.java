package pzagent.cerebellum;

/**
 * The threat guard of a navigation order (soak-v2-final gen 31, 07:13:23-07:13:47: a head order walked straight back into a pack
 * of seven, 4 then 5 then 5-7 zombies in view on the way, and the order never noticed). Pure arithmetic over the reachable
 * zombies of {@link Threats} (walled-off ones are not in its arrays at all); no game types.
 */
final class NavGuard {
    private NavGuard() { }

    /** One standing zombie this close, from any side, stops a walk. 0.7.4: 2.2 -> 2.8 (an ordinary player stops two and a half tiles out, never inside two). */
    static final float ONE_DIST = 2.8f;
    /** Two standing zombies this close that are ahead of the walk or closing in stop it. 0.7.4: 4.0 -> 4.5. */
    static final float PAIR_DIST = 4.5f;
    /** A crawler bites from this far (IsoZombie.CRAWLER_DAMAGE_RANGE is 1.5) but is slow: farther ones are not a reason to stop. */
    static final float CRAWLER_DIST = 1.5f;
    /** A zombie within the pair distance counts when its offset makes at least this cosine with the heading... */
    static final float AHEAD_COS = 0.2f;
    /** ...or when it closes in at least this fast (tiles/s). */
    static final float CLOSING = 0.25f;

    static final int CLEAR = 0;
    static final int ONE_CLOSE = 1;
    static final int PAIR_CLOSE = 2;

    /**
     * @param cosHeading cosine between the walking direction and the offset to the zombie (1 = dead ahead)
     * @param closing    the zombie's speed towards the character in tiles/s
     * @param window     the line to the zombie runs through a window
     * @param climbing   the zombie is vaulting a fence or a window
     */
    static int verdict(int n, float[] dist, float[] cosHeading, float[] closing, boolean[] prone, boolean[] crawling, boolean[] window,
                       boolean[] climbing) {
        int pair = 0;
        for (int i = 0; i < n; i++) {
            // a fallen one is no threat to a walk; one on the far side of a window cannot walk through it (unless it is already climbing)
            if (prone[i] || window[i] && !climbing[i]) {
                continue;
            }
            float d = dist[i];
            if (crawling[i]) {
                if (d <= CRAWLER_DIST) {
                    return ONE_CLOSE;
                }
                continue;
            }
            if (d <= ONE_DIST) {
                return ONE_CLOSE;
            }
            if (d <= PAIR_DIST && (cosHeading[i] >= AHEAD_COS || closing[i] >= CLOSING)) {
                pair++;
            }
        }
        return pair >= 2 ? PAIR_CLOSE : CLEAR;
    }

    /**
     * Fresh bleeding or a real loss of health since the order began: true means the walk is over (a character that keeps walking
     * with a bitten neck loses 3.7 hp/s: gen 30 walked 11 s into a room in that state). {@code baseBleeding} is the count when the
     * order was adopted.
     */
    static boolean hurt(int bleedingParts, int baseBleeding, float health, float baseHealth) {
        return hurtReason(bleedingParts, baseBleeding, health, baseHealth) != null;
    }

    /**
     * Why the walk has to end, or null (bridge 0.7.3). A new bleeding part is {@code bleed_new}: the character was hurt on the
     * way. Health going down with no new wound is {@code health_drop}: glass in a part, a soiled dressing, an illness, an
     * overload — nothing bit the character, and telling the thinking layer it "started bleeding" sent it hunting for a
     * wound that is not there.
     */
    static String hurtReason(int bleedingParts, int baseBleeding, float health, float baseHealth) {
        if (bleedingParts > baseBleeding) {
            return "bleed_new";
        }
        if (health < baseHealth - HURT_HEALTH) {
            return "health_drop";
        }
        return null;
    }

    /** Health lost since the order began that ends a walk even without a new wound. */
    static final float HURT_HEALTH = 4f;

    static final String ON_THREAT_STOP = "stop";
    static final String ON_THREAT_EVADE = "evade";
    static final String ON_THREAT_FIGHT = "fight_single";

    /** Outdoor travel defaults to smooth inline evade; indoor approach/enter/room defaults to stop so callers see room threats. */
    static String defaultOnThreat(String navStance) {
        if ("head".equals(navStance) || "goto".equals(navStance)) {
            return ON_THREAT_EVADE;
        }
        return ON_THREAT_STOP;
    }

    static String normalizeOnThreat(String raw, String navStance) {
        if (raw == null || raw.isBlank()) {
            return defaultOnThreat(navStance);
        }
        String norm = raw.trim().toLowerCase();
        if (ON_THREAT_EVADE.equals(norm) || ON_THREAT_FIGHT.equals(norm) || ON_THREAT_STOP.equals(norm)) {
            return norm;
        }
        return defaultOnThreat(navStance);
    }

    static final float STEER_MAX_DIST = 5.5f;
    static final float STEER_MIN_DIST = 1.6f;

    /**
     * Bridge 0.7.8: smooth lateral steering around nearby standing zombies (1.6..5.5 tiles) on open ground,
     * capped to <= 55 deg from the desired heading so the body glides past stragglers without stopping.
     * Returns true when a lateral offset was applied into {@code outXY}.
     */
    static boolean steerVector(
            float px, float py, float vx, float vy,
            int n, float[] zx, float[] zy, float[] dist,
            boolean[] prone, boolean[] window, boolean[] climbing,
            float[] outXY) {
        float vLen = (float) Math.hypot(vx, vy);
        if (vLen < 1e-3f || n <= 0) {
            outXY[0] = vx;
            outXY[1] = vy;
            return false;
        }
        float hx = vx / vLen;
        float hy = vy / vLen;
        float perpX = -hy;
        float perpY = hx;

        float latForce = 0f;
        for (int i = 0; i < n; i++) {
            if (prone[i] || (window[i] && !climbing[i])) {
                continue;
            }
            float d = dist[i];
            if (d > STEER_MAX_DIST || d < 0.05f) {
                continue;
            }
            float rx = zx[i] - px;
            float ry = zy[i] - py;
            float fwd = (rx * hx + ry * hy) / d;
            if (fwd < -0.15f) {
                continue;
            }
            float side = (rx * perpX + ry * perpY) / d;
            float clamped = Math.max(STEER_MIN_DIST, d);
            float weight = (STEER_MAX_DIST - clamped) / (STEER_MAX_DIST - STEER_MIN_DIST);
            float pushSign = side >= 0f ? -1f : 1f;
            latForce += pushSign * weight * (0.45f + 0.55f * Math.max(0f, fwd));
        }
        if (Math.abs(latForce) < 0.05f) {
            outXY[0] = vx;
            outXY[1] = vy;
            return false;
        }
        // tan(55 deg) ~= 1.42; cap lateral component so steering never reverses the walk
        float capped = Math.max(-1.25f, Math.min(1.25f, latForce));
        outXY[0] = (hx + perpX * capped) * vLen;
        outXY[1] = (hy + perpY * capped) * vLen;
        return true;
    }
}
