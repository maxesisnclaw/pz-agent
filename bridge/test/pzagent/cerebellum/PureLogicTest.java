package pzagent.cerebellum;

import pzagent.perception.CalendarDay;

/**
 * The game-free rules of the cerebellum and the calendar day (bridge/test.ps1 compiles Tactics, SpinWatch, CalendarDay and this class
 * with -Xlint:all -Werror and runs it; no game jar). Every case names the soak-v2 live incident it comes from.
 */
public final class PureLogicTest {
    private static int checks;
    private static int failures;

    private static void check(boolean ok, String what) {
        checks++;
        if (!ok) {
            failures++;
            System.out.println("FAIL: " + what);
        }
    }

    public static void main(String[] args) {
        hardship2Harvest();
        hardship3Pocket();
        hardship1Peel();
        hardship4CalendarDay();
        System.out.println(checks + " checks, " + failures + " failures");
        if (failures > 0) {
            System.exit(1);
        }
    }

    /** soak-v2 04:21-04:24: 104 s stepping on a fallen zombie, never a swing, because a zombie standing still 5 tiles off was "the target". */
    private static void hardship2Harvest() {
        // standing zombie five tiles away not closing in: not live; a fallen one underfoot comes first
        boolean live = Tactics.live(true, 5.1f, false, 0f);
        check(!live, "a zombie standing still 5.1 tiles off is not a live threat");
        check(Tactics.harvestFirst(true, true, live ? 1 : 0, false), "the fallen zombie is finished while the only standing one is idle (old rule: never)");
        // ...but one coming in is live, and then the stand-on-it wait applies
        check(Tactics.live(true, 5.1f, false, 0.3f), "a zombie 5 tiles off closing at 0.3 tiles/s is live");
        check(!Tactics.harvestFirst(true, true, 1, false), "with a live standing zombie the fallen one is held down first");
        check(Tactics.harvestFirst(true, true, 1, true), "after the wait ran out the fallen one is finished even with a live zombie that is not yet in reach");
        check(!Tactics.harvestFirst(true, false, 0, true), "nothing fallen, nothing to harvest");
        check(!Tactics.harvestFirst(false, true, 0, true), "no standing target at all is the plain harvest branch's business");
        check(Tactics.live(true, 2.0f, false, 0f), "a standing zombie inside arm's reach is live even standing still");
        check(!Tactics.live(true, 9.5f, false, 1.0f), "closing in from beyond 9 tiles is not live yet");
        check(Tactics.live(true, 6.0f, true, 0f), "a zombie vaulting a fence is live");
        check(!Tactics.live(false, 1.0f, false, 1.0f), "a fallen zombie is never a live (standing) threat");
        check(!Tactics.suppressExpired(100, Float.POSITIVE_INFINITY), "1.7 s on a fallen zombie: keep waiting");
        check(Tactics.suppressExpired(151, 4.0f), "2.5 s+ on a fallen zombie with nothing within 2.4 tiles: finish it");
        check(Tactics.suppressExpired(400, Float.POSITIVE_INFINITY), "no live zombie at all and long past the wait: finish it");
        check(!Tactics.suppressExpired(400, 1.6f), "a live zombie inside 2.4 tiles keeps the fallen one pressed");
    }

    /** soak-v2 04:42 / 04:58: 45 s weapon-up at zombies behind a wall (a fight order never ended). */
    private static void hardship3Pocket() {
        check(Tactics.walledOff(Tactics.LOS_WALL, 0.6f), "a solid wall hides a zombie at any distance");
        check(Tactics.walledOff(Tactics.LOS_WALL, 8f), "a solid wall hides a far zombie");
        check(!Tactics.walledOff(Tactics.LOS_OPEN, 3f), "an open line leaves the zombie in the pocket");
        check(!Tactics.walledOff(Tactics.LOS_DOOR, 1.0f), "a zombie at a shut door right next to us can open it: still in the pocket");
        check(Tactics.walledOff(Tactics.LOS_DOOR, 3.5f), "a zombie behind a shut door further off is out of the pocket");
    }

    /** soak-v2 04:30:25-52: three zombies in a living room, 26 s of peel_retreat circling, no shove, eight bites. */
    private static void hardship1Peel() {
        check(Tactics.guardable(1.0f, false, false, false, false), "a standing zombie 1.0 tiles away is shoved");
        check(Tactics.guardable(0.35f, false, false, false, false), "a zombie on top of us is shoved");
        check(!Tactics.guardable(1.3f, false, false, false, false), "1.3 tiles is not bite range yet");
        check(!Tactics.guardable(0.8f, true, false, false, false), "a fallen zombie is not shoved");
        check(!Tactics.guardable(0.8f, false, true, false, false), "a crawler is not shoved");
        check(!Tactics.guardable(0.8f, false, false, true, false), "a vaulting zombie is not shoved");
        check(!Tactics.guardable(0.8f, false, false, false, true), "a zombie already reeling from a shove is not shoved again");
        check(Tactics.trailing(1.0f, -0.5f, 3.0f), "a zombie behind a character running away is left behind");
        check(!Tactics.trailing(0.5f, -0.5f, 3.0f), "one already on the character is shoved even from behind");
        check(!Tactics.trailing(1.0f, -0.5f, 0.4f), "a character that is not getting away shoves whatever is on it");
        check(!Tactics.trailing(1.0f, 0.4f, 3.0f), "a zombie ahead of the runner is in the way: shoved");
        check(Tactics.trapped(0.9f, false, 2, 0.5f), "0.9 tiles net in 3 s with zombies on the character = trapped (the 26 s of circling had ~2)");
        check(!Tactics.trapped(6.0f, false, 2, 0.5f), "a retreat that moved 6 tiles is not trapped");
        check(!Tactics.trapped(-1f, false, 2, 0.5f), "no 3 s of history yet: not trapped");
        check(!Tactics.trapped(0.5f, true, 2, 0.5f), "calm (nothing standing near) is not trapped");
        check(!Tactics.trapped(0.5f, false, 0, Float.POSITIVE_INFINITY), "no live zombie: not trapped");
        check(!Tactics.trapped(0.5f, false, 1, 6.0f), "a live zombie 6 tiles off does not count");
        check(Tactics.wayClear(0, Float.POSITIVE_INFINITY), "nothing live: the way is clear");
        check(!Tactics.wayClear(1, 1.4f), "a live zombie 1.4 tiles away still blocks the way");

        // SpinWatch: running round a small room nets almost nothing; running to a door nets a lot
        SpinWatch circle = new SpinWatch();
        float net = -1f;
        int answers = 0;
        for (long f = 1; f <= 400; f++) {
            double a = f / 40.0;
            float r = circle.record(f, (float) (2154.5 + Math.cos(a)), (float) (6089.5 + Math.sin(a)));
            if (r >= 0f) {
                net = r;
                answers++;
            }
        }
        check(answers > 0 && net >= 0f, "the ring gives an answer once three seconds are in it");
        check(circle.speed() > 1.0f, "circling is fast movement (" + circle.speed() + " tiles/s)");
        SpinWatch line = new SpinWatch();
        float lineNet = -1f;
        for (long f = 1; f <= 200; f++) {
            float r = line.record(f, 2152f + f * 0.04f, 6089f + f * 0.04f);
            if (r >= 0f) {
                lineNet = r;
            }
        }
        check(lineNet > 5f, "a straight run nets its length (" + lineNet + ")");
        check(line.segmentX() > 0f && line.segmentY() > 0f, "the last segment points the way the character is going");
        SpinWatch early = new SpinWatch();
        float firstAnswer = 0f;
        for (long f = 1; f <= 150; f++) {
            firstAnswer = early.record(f, 1f, 1f);
        }
        check(firstAnswer < 0f, "not a full three seconds: no answer (150 frames)");
        // a character that circles one tile wide for three seconds is under the trapped threshold, one that circles four tiles wide is not
        SpinWatch tiny = new SpinWatch();
        float tinyNet = -1f;
        for (long f = 1; f <= 400; f++) {
            double a = f / 30.0;
            float r = tiny.record(f, (float) (10 + 0.4 * Math.cos(a)), (float) (10 + 0.4 * Math.sin(a)));
            if (r >= 0f) {
                tinyNet = r;
            }
        }
        check(tinyNet >= 0f && tinyNet < Tactics.TRAPPED_NET, "a 0.4-radius shuffle nets under " + Tactics.TRAPPED_NET + " (" + tinyNet + ")");
    }

    /** soak-v2: "游戏第 1 天" still at 06:28 on 10 July; 9 July is day 1, the first midnight makes it day 2. */
    private static void hardship4CalendarDay() {
        // GameTime.getWorldAgeHours(): nights * 24 + (tod >= 7 ? tod - 7 : tod + 17); the world starts 9 July 09:00 with nights = 0
        check(CalendarDay.of(2.0) == 1, "9 July 09:00 is day 1");
        check(CalendarDay.of(16.98) == 1, "9 July 23:59 is still day 1");
        check(CalendarDay.of(17.0) == 2, "10 July 00:00 is day 2 (the old formula said " + ((int) Math.floor(17.0 / 24.0) + 1) + ")");
        check(CalendarDay.of(23.47) == 2, "10 July 06:28 is day 2 (the old formula said " + ((int) Math.floor(23.47 / 24.0) + 1) + ")");
        check(CalendarDay.of(24.0) == 2, "10 July 07:00 is day 2");
        check(CalendarDay.of(26.0) == 2, "10 July 09:00 is day 2");
        check(CalendarDay.of(41.0) == 3, "11 July 00:00 is day 3");
        check(CalendarDay.of(47.98) == 3, "11 July 06:59 is day 3");
        check(CalendarDay.of(48.0) == 3, "11 July 07:00 is day 3");
        check(CalendarDay.of(65.0) == 4, "12 July 00:00 is day 4");
    }
}
