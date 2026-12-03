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
        finalSoakStunLock();
        finalSoakProgressWatch();
        finalSoakNavGuard();
        navHazardGlassAndBush();
        peelFinishedAndNavSteering();
        finalSoakPeelCalm();
        gen14GuardPace();
        gen14Breakout();
        gen14PeelDirection();
        doorCourtesyWindow();
        doorCourtesyInnerAndOuter();
        doorCourtesyNeverTwice();
        doorCourtesyZombieAtTheFrame();
        stuckWatchWall();
        stuckWatchHolds();
        stuckWatchStallAndBusy();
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

    // ------------------------------------------------------------------------------------------------------------------------------
    // soak-v2-final (70 min, HEAD 1811f44): the last three fatal defects
    // ------------------------------------------------------------------------------------------------------------------------------

    /**
     * 06:53:29 and 07:00:09: 1,919 and 1,227 swing frames, no kill. Reproduced on B42.22.2 (verify-fixes2): a zombie stuck in its hit reaction
     * 1.26 tiles off took 0.05-0.3 health per crowbar blow and was re-stunned by each one for 10 s and more, while the fallen zombie under the
     * character's feet (0.3-2.5 per floor blow) waited because the standing branch owned every frame.
     */
    private static void finalSoakStunLock() {
        check(Tactics.liveAllStunned(1, 1, 1.26f), "the only live zombie is stunned 1.26 tiles off: the fallen can be finished meanwhile");
        check(!Tactics.liveAllStunned(2, 1, 1.26f), "one of two live zombies is not stunned: the standing branch keeps the frame");
        check(!Tactics.liveAllStunned(1, 1, 0.8f), "a stunned zombie already inside 1 tile is next to the character: no turning away");
        check(!Tactics.liveAllStunned(0, 0, Float.POSITIVE_INFINITY), "no live zombie: nothing is stunned");
        check(Tactics.harvestFirst(true, true, 1, false, true), "stunned standing target + a fallen one under foot: the fallen one comes first (old rule: never)");
        check(!Tactics.harvestFirst(true, true, 1, false, false), "an active standing zombie still comes before the fallen one");
        check(!Tactics.harvestFirst(true, false, 1, false, true), "nothing fallen: nothing to finish");
    }

    /** The guard: a window with no kill, no zombie fewer and under 0.6 health taken off is a stalled one; the second in a row is reported. */
    private static void finalSoakProgressWatch() {
        ProgressWatch w = new ProgressWatch();
        int answer = 0;
        long f = 0;
        // 06:53:29: two zombies (health 6 and 5), 45 s of presses that take 0.2 off in total
        for (; f < 30; f++) {
            answer = w.update(f, true, 4, 11f, 2);
        }
        check(answer == 0, "nothing is flagged in the first half second");
        int firstStall = 0;
        int secondStall = 0;
        float health = 11f;
        for (; f < 45 * 60; f++) {
            if (f % 80 == 0) {
                health -= 0.01f;
            }
            int r = w.update(f, true, 4, health, 2);
            if (r == 1 && firstStall == 0) {
                firstStall = (int) f;
            }
            if (r == 2 && secondStall == 0) {
                secondStall = (int) f;
            }
        }
        check(firstStall > 0 && firstStall <= 30 + ProgressWatch.WINDOW_FRAMES, "the first stalled window is flagged after 7 s (frame " + firstStall + ")");
        check(secondStall > firstStall && secondStall <= 30 + 2 * ProgressWatch.WINDOW_FRAMES, "the second one is flagged after 14 s (frame " + secondStall + "): reported, not 45 s of swings");

        ProgressWatch hurt = new ProgressWatch();
        int flagged = 0;
        float hp = 6f;
        int killed = 4;
        for (long g = 0; g < 40 * 60; g++) {
            if (g % 84 == 0) {
                hp -= 0.9f; // a blow that takes 0.9 off every 1.4 s: slow but real
            }
            if (hp <= 0f) {
                killed++; // it dies after seven blows; the next one steps up
                hp = 6f;
            }
            flagged += hurt.update(g, true, killed, hp, 1) > 0 ? 1 : 0;
        }
        check(flagged == 0, "a fight that really takes health off (0.9 per blow) is never flagged");

        ProgressWatch killing = new ProgressWatch();
        int kills = 4;
        int flaggedKill = 0;
        for (long g = 0; g < 30 * 60; g++) {
            if (g % 400 == 399) {
                kills++;
            }
            flaggedKill += killing.update(g, true, kills, 8f, 2) > 0 ? 1 : 0;
        }
        check(flaggedKill == 0, "a kill every 6.7 s keeps the guard quiet");

        ProgressWatch idle = new ProgressWatch();
        int idleFlags = 0;
        for (long g = 0; g < 30 * 60; g++) {
            idleFlags += idle.update(g, false, 4, 9f, 2) > 0 ? 1 : 0;
        }
        check(idleFlags == 0, "nothing engaged (a pocket of idle zombies) is not a stalled fight");

        ProgressWatch arrivals = new ProgressWatch();
        int arrivalFlags = 0;
        float h2 = 5f;
        int n2 = 1;
        for (long g = 0; g < 8 * 60; g++) {
            if (g == 200) {
                h2 += 6f; // two more arrive: the bar they are taken down from goes up
                n2 = 3;
            }
            arrivalFlags += arrivals.update(g, true, 4, h2, n2) > 0 ? 1 : 0;
        }
        check(arrivalFlags <= 1, "late arrivals do not count as progress made (and the first 7 s after them are a fresh window)");
        w.reset();
        check(w.stage() == 0, "reset clears the stage");
    }

    /** gen 31, 07:13:23-07:13:47: a head order walked into 4, 5, then 5-7 zombies with nothing stopping it; gen 30 walked bleeding. */
    private static void finalSoakNavGuard() {
        float[] dist = new float[24];
        float[] cos = new float[24];
        float[] closing = new float[24];
        boolean[] prone = new boolean[24];
        boolean[] crawling = new boolean[24];
        boolean[] window = new boolean[24];
        boolean[] climbing = new boolean[24];
        // nobody
        check(NavGuard.verdict(0, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.CLEAR, "no zombie: the walk goes on");
        // four zombies dead ahead at 8 tiles: not yet
        for (int i = 0; i < 4; i++) {
            dist[i] = 8f;
            cos[i] = 0.9f;
        }
        check(NavGuard.verdict(4, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.CLEAR, "four zombies 8 tiles ahead: still walking (the guard is for 4 tiles)");
        // ...at 3.9 tiles ahead: stop
        for (int i = 0; i < 4; i++) {
            dist[i] = 3.9f;
        }
        check(NavGuard.verdict(4, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.PAIR_CLOSE, "four zombies 3.9 tiles ahead stop the walk (gen 31 walked on into seven)");
        // one at 3.9 ahead is not enough, one at 2.1 is
        check(NavGuard.verdict(1, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.CLEAR, "a single zombie 3.9 tiles ahead: keep walking");
        dist[0] = 2.1f;
        check(NavGuard.verdict(1, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.ONE_CLOSE, "a single zombie 2.1 tiles off stops the walk");
        // 0.7.4: an ordinary player stops 2.5-2.8 tiles out, never inside two — the single-zombie distance is 2.8
        dist[0] = 2.3f;
        check(NavGuard.verdict(1, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.ONE_CLOSE, "a single zombie 2.3 tiles off now stops the walk (0.7.3 walked on until 2.2)");
        dist[0] = 2.7f;
        check(NavGuard.verdict(1, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.ONE_CLOSE, "2.7 tiles is still inside the 2.8 stop line");
        dist[0] = 2.9f;
        check(NavGuard.verdict(1, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.CLEAR, "2.9 tiles is outside the 2.8 stop line");
        check(NavGuard.ONE_DIST == 2.8f && NavGuard.PAIR_DIST == 4.5f, "0.7.4 distances: one at 2.8, a pair at 4.5");
        // behind us, not closing: two at 3 tiles do not count; closing in they do
        for (int i = 0; i < 2; i++) {
            dist[i] = 3f;
            cos[i] = -0.8f;
            closing[i] = 0f;
        }
        check(NavGuard.verdict(2, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.CLEAR, "two zombies 3 tiles behind and not closing: not ahead, not coming");
        closing[0] = 0.6f;
        closing[1] = 0.5f;
        check(NavGuard.verdict(2, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.PAIR_CLOSE, "the same two closing in at 0.5 tiles/s stop the walk");
        // 0.7.4: the pair distance is 4.5 (two zombies advancing stop the walk a tile and a half further out)
        for (int i = 0; i < 2; i++) {
            dist[i] = 4.4f;
            cos[i] = 0.9f;
        }
        check(NavGuard.verdict(2, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.PAIR_CLOSE, "two zombies 4.4 tiles ahead stop the walk");
        dist[0] = 4.6f;
        dist[1] = 4.6f;
        check(NavGuard.verdict(2, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.CLEAR, "two zombies 4.6 tiles ahead do not (the old 4.0 line was inside this)");
        // fallen, crawling, behind a window: do not count
        prone[0] = true;
        prone[1] = true;
        check(NavGuard.verdict(2, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.CLEAR, "fallen zombies are no threat to a walk");
        prone[0] = false;
        prone[1] = false;
        dist[0] = 1.0f;
        window[0] = true;
        check(NavGuard.verdict(1, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.CLEAR, "a zombie 1 tile away on the far side of a window of the safehouse never trips the guard");
        climbing[0] = true;
        check(NavGuard.verdict(1, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.ONE_CLOSE, "...unless it is already climbing in");
        climbing[0] = false;
        window[0] = false;
        crawling[0] = true;
        dist[0] = 2.0f;
        check(NavGuard.verdict(1, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.CLEAR, "a crawler 2 tiles off is slow: no stop");
        dist[0] = 1.4f;
        check(NavGuard.verdict(1, dist, cos, closing, prone, crawling, window, climbing) == NavGuard.ONE_CLOSE, "a crawler within its 1.5 bite range stops the walk");

        // bleeding: gen 30 07:00:56 walked eleven seconds with a bitten neck
        check(NavGuard.hurt(2, 1, 99f, 100f), "a new bleeding part during the walk ends it");
        check(!NavGuard.hurt(1, 1, 99f, 100f), "the same wounds as at the start: no new reason");
        check(NavGuard.hurt(1, 1, 90f, 100f), "ten health lost since the start ends the walk even without a new wound");
        check(!NavGuard.hurt(0, 0, 100f, 100f), "a healthy walk is left alone");
        // 0.7.3: the reason is named, so a bare health drop is not reported as a new wound
        check("bleed_new".equals(NavGuard.hurtReason(2, 1, 100f, 100f)), "a new bleeding part is named bleed_new");
        check("bleed_new".equals(NavGuard.hurtReason(1, 0, 80f, 100f)), "a new wound wins over the health it cost");
        check("health_drop".equals(NavGuard.hurtReason(1, 1, 90f, 100f)), "health falling with the same wounds is health_drop, not bleed_new");
        check("health_drop".equals(NavGuard.hurtReason(0, 0, 94.5f, 100f)), "5.5 health lost with no wound at all is health_drop");
        check(NavGuard.hurtReason(0, 0, 96.5f, 100f) == null, "3.5 health lost is inside the guard's slack: no reason at all");
        check(NavGuard.hurtReason(1, 1, 100f, 100f) == null, "nothing new and full health: null");
    }

    /**
     * gen 14, 15:07:09-15:08:00: four zombies stayed 0.4-1.3 tiles off a retreating character for 50 s; the net movement was 0.0-0.9 tiles in every 3 s.
     * A zombie inside 0.8 tiles is never "trailing" a runner that has not got up speed, so each frame had a guard shove to make and the legs never moved.
     */
    private static void gen14GuardPace() {
        check(!Tactics.trailing(0.5f, -1f, 0.3f), "a zombie 0.5 tiles behind a character that is going nowhere is not trailing (the shove stays possible)");
        check(!Tactics.guardShoveDue(10, false), "10 frames after a shove, the way open: no new shove (keep running)");
        check(!Tactics.guardShoveDue(74, false), "74 frames after a shove, the way open: still running");
        check(Tactics.guardShoveDue(75, false), "1.25 s after a shove the pace is due again");
        check(Tactics.guardShoveDue(1000, false), "no shove for a long time: due");
        check(Tactics.guardShoveDue(5, true), "a zombie that stands in the way is shoved at once, whatever the pace");
        // is it in the way? (dot of its offset with the unit heading, over its distance)
        check(Tactics.zombieAhead(0.9f, 1.0f), "straight ahead is in the way");
        check(Tactics.zombieAhead(0.5f, 1.0f), "60 degrees off the heading is the edge of the way");
        check(!Tactics.zombieAhead(0.2f, 1.0f), "nearly sideways is not in the way");
        check(!Tactics.zombieAhead(-0.8f, 0.8f), "a zombie behind the heading is not in the way");
        check(!Tactics.zombieAhead(0f, 0f), "a zombie at distance zero gives no direction");
        check(Tactics.GUARD_PACE_FRAMES == 75, "the pace is 1.25 s at 60 Hz");
    }

    /** gen 14: six outdoor `trapped` verdicts, each a 6 s stand-and-fight with a weapon that had taken nothing off the pack (28 of 47 s). */
    private static void gen14Breakout() {
        check(Tactics.breakoutFirst(false, 0, 0.8f), "the first going-nowhere in the open is a breakout (run for it), not a fight");
        check(Tactics.breakoutFirst(false, 1, 0.8f), "the second one too");
        check(!Tactics.breakoutFirst(false, 2, 0.8f), "after two breakouts the close fight is the answer");
        check(!Tactics.breakoutFirst(true, 0, 0.8f), "indoors (walls) it is the fight at once, as before");
        check(!Tactics.breakoutFirst(false, 0, 0.05f), "no breath left to run with: fight");
        check(Tactics.BREAKOUT_FRAMES == 120, "a breakout is 2 s");
    }

    /** gen 14: `dir: "SE"` / `"S"` was asked for with zombies on the character; the named way is a lean and is dropped while it is shut. */
    private static void gen14PeelDirection() {
        check(Tactics.peelDirOpen(5, 0f), "five open steps and nobody in it: the named way counts");
        check(Tactics.peelDirOpen(3, 0.29f), "three open steps, a zombie far enough off: still open");
        check(!Tactics.peelDirOpen(2, 0f), "a wall or fence two steps ahead: shut");
        check(!Tactics.peelDirOpen(5, 0.3f), "a standing zombie 2.8 tiles dead ahead: shut");
        check(!Tactics.peelDirOpen(0, 1f), "walled and crowded: shut");
        // the weight of one zombie straight ahead is cos / (dist + 0.5): where the threshold falls
        check(1f / (2.8f + 0.5f) >= Tactics.PEEL_DIR_MAX_SECTOR - 0.01f, "the sector weight of one zombie 2.8 tiles ahead reaches the threshold");
        check(1f / (4.0f + 0.5f) < Tactics.PEEL_DIR_MAX_SECTOR, "one zombie 4 tiles ahead does not shut the named way");
    }

    /** Bridge 0.7.1: the door pulled shut behind the character, 0.6-1.3 tiles beyond the frame. */
    private static void doorCourtesyWindow() {
        check(DoorCourtesy.inWindow(0.6f, 0f), "0.6 tiles past the frame: now");
        check(DoorCourtesy.inWindow(1.3f, 0.2f), "1.3 tiles past: last moment");
        check(DoorCourtesy.inWindow(1.0f, 0.89f), "walked through at the edge of the line");
        check(!DoorCourtesy.inWindow(0.5f, 0f), "standing at the middle of the next square (0.5): not clear of the frame yet");
        check(!DoorCourtesy.inWindow(0.0f, 0f), "in the doorway: never");
        check(!DoorCourtesy.inWindow(-0.7f, 0f), "on the side it came from: never (that would shut it in its own face)");
        check(!DoorCourtesy.inWindow(1.31f, 0f), "1.3 tiles is the limit: later the door stays open");
        check(!DoorCourtesy.inWindow(1.0f, 1.2f), "past the side of the frame, not through it");
    }

    private static void doorCourtesyInnerAndOuter() {
        // a walk (enter_building / go_room / goto / approach / head) shuts the house door only
        check(DoorCourtesy.exteriorDoor(true, false), "a room on one side, outdoors on the other: the house door");
        check(DoorCourtesy.exteriorDoor(false, true), "...whichever way it is crossed");
        check(!DoorCourtesy.exteriorDoor(true, true), "a room on both sides: an inner door");
        check(!DoorCourtesy.exteriorDoor(false, false), "outdoors on both sides (a garden gate): not the house door");
        float clear = Float.POSITIVE_INFINITY;
        check(DoorCourtesy.shouldClose(true, false, true, true, false, 0.9f, 0f, clear), "a walk shuts the house door");
        check(!DoorCourtesy.shouldClose(true, false, false, true, false, 0.9f, 0f, clear), "a walk leaves the inner doors of the house open (sight lines)");
        check(DoorCourtesy.shouldClose(true, true, false, true, false, 0.9f, 0f, clear), "a retreat out of a house shuts the inner doors too");
        check(DoorCourtesy.shouldClose(true, true, true, true, false, 0.9f, 0f, clear), "...and the house door");
        check(!DoorCourtesy.shouldClose(false, true, true, true, false, 0.9f, 0f, clear), "autoCloseDoors:false turns it off, retreat or not");
        check(!DoorCourtesy.shouldClose(true, false, true, false, false, 0.9f, 0f, clear), "a door that is shut already is left alone");
    }

    private static void doorCourtesyNeverTwice() {
        check(!DoorCourtesy.shouldClose(true, true, true, true, true, 0.9f, 0f, Float.POSITIVE_INFINITY), "one door once per trip: never opened and shut again");
        check(DoorCourtesy.key(10, 20, 11, 20, 0) == DoorCourtesy.key(11, 20, 10, 20, 0), "the same door edge is the same key from both sides");
        check(DoorCourtesy.key(10, 20, 10, 21, 0) == DoorCourtesy.key(10, 21, 10, 20, 0), "...north-south too");
        check(DoorCourtesy.key(10, 20, 11, 20, 0) != DoorCourtesy.key(10, 21, 11, 21, 0), "two neighbouring doors are two keys");
        check(DoorCourtesy.key(10, 20, 11, 20, 0) != DoorCourtesy.key(10, 20, 11, 20, 1), "the same square pair on another floor is another door");
        check(DoorCourtesy.key(10, 20, 10, 21, 0) != DoorCourtesy.key(10, 20, 11, 20, 0), "an east-west and a north-south door of one square are two keys");
    }

    private static void doorCourtesyZombieAtTheFrame() {
        check(!DoorCourtesy.zombieFree(0.4f), "a zombie in the doorway: a door does not close on it");
        check(!DoorCourtesy.zombieFree(1.2f), "a zombie at the frame (next square): not now");
        check(DoorCourtesy.zombieFree(1.25f), "a zombie 1.25 tiles from the middle of the door is clear of the frame");
        check(DoorCourtesy.zombieFree(Float.POSITIVE_INFINITY), "nobody about");
        check(!DoorCourtesy.shouldClose(true, true, true, true, false, 0.9f, 0f, 0.8f), "a retreat does not shut a door on a zombie that is at the frame");
        check(DoorCourtesy.shouldClose(true, true, true, true, false, 0.9f, 0f, 3.0f), "a zombie 3 tiles behind: the door goes shut in its face");
    }

    /** gen 32, 07:19:04-07:19:06: two zombies pushed over, two tiles of retreat, "peeled", then the character bled to death. gen 31: peeled after 2 tiles, turned back. */
    private static void finalSoakPeelCalm() {
        check(Tactics.peelCalmDistance(false, false) == 6.5f, "an unhurt retreat is over at 6.5 tiles");
        check(Tactics.peelCalmDistance(true, false) == 7.5f, "a bleeding one needs 7.5 tiles outdoors (the 4-5 s of a dressing)");
        check(Tactics.peelCalmDistance(true, true) == 6.0f, "...6 indoors, where walls and shut doors have already taken the rest out");
        check(!Tactics.peelCalm(2.1f, Tactics.peelCalmDistance(true, false)), "a fallen zombie 2.1 tiles away (it gets up) is not a calm");
        check(!Tactics.peelCalm(7.4f, Tactics.peelCalmDistance(true, false)), "7.4 tiles is not enough for a bleeding character");
        check(Tactics.peelCalm(7.6f, Tactics.peelCalmDistance(true, false)), "7.6 tiles is");
        check(!Tactics.peelCalm(6.4f, Tactics.peelCalmDistance(false, false)), "6.4 tiles is not enough for an unhurt one");
        check(Tactics.peelCalm(Float.POSITIVE_INFINITY, Tactics.peelCalmDistance(true, false)), "nobody reachable at all is a calm");
        check(Tactics.peelApproaching(7.0f, 8.0f), "the nearest zombie that came a tile closer since the calm began starts it over");
        check(!Tactics.peelApproaching(7.9f, 8.0f), "0.1 tiles closer is noise");
        check(!Tactics.peelApproaching(Float.POSITIVE_INFINITY, Float.POSITIVE_INFINITY), "nobody there: nothing approaches");
    }

    private static final long MS = 1_000_000L;

    /** Live 2026-12-01 15:54 / 15:56: a body that did not move for 5 s on a leg the planner called open. 0.7.2: 0.7 s windows, third strike gives up, 2.1 s. */
    private static void stuckWatchWall() {
        check(StuckWatch.worstCaseNs() == 2_100 * MS, "the worst case of a body that never moves is three 0.7 s windows: 2.1 s");
        StuckWatch w = new StuckWatch();
        long idxSince = 0L;
        w.restart(0L, 10f, 20f);
        check(w.check(699 * MS, idxSince, 10f, 20f, false) == StuckWatch.Verdict.OK, "0.699 s: the window has not ended");
        check(w.check(700 * MS, idxSince, 10.05f, 20f, false) == StuckWatch.Verdict.STUCK, "0.7 s, 0.05 tiles: a strike (limit 0.10)");
        idxSince = 700 * MS;
        check(w.check(1_399 * MS, idxSince, 10.05f, 20f, false) == StuckWatch.Verdict.OK, "the next window runs from the check");
        check(w.check(1_400 * MS, idxSince, 10.05f, 20f, false) == StuckWatch.Verdict.STUCK, "1.4 s: second strike, replan again");
        check(w.strikes() == 2, "two strikes");
        check(w.check(2_100 * MS, idxSince, 10.05f, 20f, false) == StuckWatch.Verdict.GIVE_UP_STUCK, "2.1 s: the third strike gives up (0.7.1: 5 s)");
        StuckWatch ok = new StuckWatch();
        ok.restart(0L, 0f, 0f);
        check(ok.check(700 * MS, 0L, 0.10f, 0f, false) == StuckWatch.Verdict.OK, "0.10 tiles in a window is walking");
        check(ok.check(1_400 * MS, 700 * MS, 0.12f, 0f, false) == StuckWatch.Verdict.STUCK, "0.02 tiles in the next window: one strike");
        check(ok.check(2_100 * MS, 1_400 * MS, 0.30f, 0f, false) == StuckWatch.Verdict.OK, "...and walking again clears the strikes");
        check(ok.strikes() == 0, "no strikes left");
    }

    /** A door swinging open or a window climb is the navigator holding the body: the wait is never a stuck body once the walk resumes. */
    private static void stuckWatchHolds() {
        StuckWatch w = new StuckWatch();
        w.restart(0L, 5f, 5f);
        // 3 s of holding at a door (restart every frame), then the walk resumes from the same spot
        for (long t = 0; t < 3_000; t += 16) {
            w.restart(t * MS, 5f, 5f);
        }
        w.restart(3_000 * MS, 5f, 5f);
        check(w.check(3_000 * MS, 3_000 * MS, 5f, 5f, false) == StuckWatch.Verdict.OK, "the first look right after a 3 s door wait is no strike");
        check(w.check(3_699 * MS, 3_000 * MS, 5f, 5f, false) == StuckWatch.Verdict.OK, "...and the window is a full 0.7 s");
        check(w.check(3_700 * MS, 3_000 * MS, 5f, 5f, false) == StuckWatch.Verdict.STUCK, "only a body that then stays put is stuck");
    }

    /** The waypoint clock (orbiting body) and the engine's own refusal of movement (hit reaction, getting up, a window worked). */
    private static void stuckWatchStallAndBusy() {
        StuckWatch w = new StuckWatch();
        w.restart(0L, 0f, 0f);
        check(w.check(2_499 * MS, 0L, 5f, 5f, false) == StuckWatch.Verdict.OK, "a waypoint 2.499 s the target while the body moves: not yet a stall");
        w.restart(2_400 * MS, 5f, 5f);
        check(w.check(2_501 * MS, 0L, 5.3f, 5f, false) == StuckWatch.Verdict.STALL, "2.5 s on one waypoint (0.7.1: 6 s): a stall, a strike");
        StuckWatch busy = new StuckWatch();
        busy.restart(0L, 0f, 0f);
        check(busy.check(100 * MS, 0L, 0f, 0f, true) == StuckWatch.Verdict.HOLD, "the engine refuses input: wait, no strike");
        check(busy.check(1_599 * MS, 1_500 * MS, 0f, 0f, true) == StuckWatch.Verdict.HOLD, "...for up to 1.5 s");
        check(busy.check(1_700 * MS, 1_650 * MS, 0f, 0f, true) != StuckWatch.Verdict.HOLD, "a body the engine refuses for longer is stuck like any other");
        StuckWatch free = new StuckWatch();
        free.restart(0L, 0f, 0f);
        free.check(100 * MS, 0L, 0f, 0f, true);
        check(free.check(900 * MS, 0L, 0f, 0f, false) == StuckWatch.Verdict.STUCK, "once the engine takes input again the normal window rules apply");
    }

    /**
     * Bridge 0.7.4: the zero-bleed tile rules. Broken glass under a bare foot (no shoes, or shoes at condition 0 — the engine's
     * own bare-foot test) is never stepped on during an ordinary walk, an escape crosses it at a price, a shod foot walks round
     * for six tiles, a bush is worth twelve (five on the way out of a house), and a bush or a tree never gets run through.
     */
    private static void navHazardGlassAndBush() {
        check(NavHazard.tilePenalty(false, true, false, false) == 0f, "clean ground costs nothing");
        check(NavHazard.tilePenalty(true, true, false, false) == NavHazard.INF, "broken glass under a bare foot is never stepped on");
        check(NavHazard.tilePenalty(true, true, false, true) == 40f, "an escape crosses broken glass barefoot for 40");
        check(NavHazard.tilePenalty(true, false, false, false) == 6f, "a shod foot walks round glass for 6");
        check(NavHazard.tilePenalty(true, false, false, true) == 6f, "shoes cost the same in an escape");
        check(NavHazard.tilePenalty(false, true, true, false) == 12f, "a bush is 12 on an ordinary walk");
        check(NavHazard.tilePenalty(false, true, true, true) == 5f, "a bush is 5 on the way out of a house");
        check(NavHazard.tilePenalty(true, true, true, true) == 45f, "glass and a bush add up in an escape");
        check(NavHazard.tilePenalty(true, true, true, false) == NavHazard.INF, "barefoot glass stays a wall whatever else is on the tile");
        check(!NavHazard.noRun(false, false, false, false, false), "open ground: running is allowed");
        check(NavHazard.noRun(true, false, false, false, false), "in trees: never run");
        check(NavHazard.noRun(false, true, false, false, false), "standing in a bush: never run");
        check(NavHazard.noRun(false, false, true, false, false), "a tree on this square: never run");
        check(NavHazard.noRun(false, false, false, true, false), "a bush as the next waypoint: never run");
        check(NavHazard.noRun(false, false, false, false, true), "a tree as the next waypoint: never run");
    }

    /** Bridge 0.7.10: small-room/zero-threat peel exit + outdoor max-distance cap + smooth outdoor lateral steering + onThreat defaults. */
    private static void peelFinishedAndNavSteering() {
        check(!Tactics.peelFinished(1.0f, 1.0f, 18f, 2.0f, 2, false, 4.0f), "outdoors with 2 zombies under 3 tiles: keep peeling");
        check(Tactics.peelFinished(3.2f, 3.2f, 18f, 2.0f, 2, false, 7.0f), "outdoors calm > PEEL_CALM_SECONDS and >3 tiles: done");
        check(Tactics.peelFinished(0.4f, 0.4f, 18f, 2.0f, 0, true, Float.POSITIVE_INFINITY), "small upper-floor bedroom with 0 reachable zombies: exits calmly without pacing");
        check(Tactics.peelFinished(1.2f, 1.2f, 18f, 3.2f, 1, true, 5.0f), "indoors enclosed and calm for PEEL_CALM_SECONDS + 1.5s: exits cleanly");
        check(!Tactics.peelFinished(1.2f, 1.2f, 18f, 2.0f, 1, true, 5.0f), "indoors with 1 zombie and calm just 2s: wait full indoor grace");
        check(Tactics.peelFinished(10.0f, 32.4f, 18f, 0.0f, 2, false, 3.5f), "outdoors path >= max(1.8*18, 18+12)=32.4 and nearest > 3.0m: cap peel and yield to L2");
        check(!Tactics.peelFinished(10.0f, 40.0f, 18f, 0.0f, 2, false, 2.5f), "outdoors path >= cap but zombie within 3.0m: do not end peel in bite range");
        check(!Tactics.peelFinished(10.0f, 40.0f, 18f, 0.0f, 2, true, 5.0f), "indoors does not trigger outdoor path cap early");

        check("stop".equals(NavGuard.normalizeOnThreat("", "head")), "HEAD defaults to stop");
        check("stop".equals(NavGuard.normalizeOnThreat("", "goto")), "GOTO defaults to stop");
        check("stop".equals(NavGuard.normalizeOnThreat("", "enter_building")), "ENTER_BUILDING defaults to stop");
        check("stop".equals(NavGuard.normalizeOnThreat("", "approach")), "APPROACH defaults to stop");
        check("evade".equals(NavGuard.normalizeOnThreat("evade", "head")), "explicit evade honored");
        check("fight_single".equals(NavGuard.normalizeOnThreat("fight_single", "head")), "explicit fight_single honored");
        check("stop".equals(NavGuard.normalizeOnThreat("stop", "head")), "explicit stop honored");

        float[] out = new float[2];
        boolean steered = NavGuard.steerVector(
                0f, 0f, 1f, 0f,
                1, new float[]{3f}, new float[]{1f}, new float[]{(float) Math.hypot(3f, 1f)},
                new boolean[]{false}, new boolean[]{false}, new boolean[]{false}, out);
        check(steered, "standing zombie ahead-right triggers smooth lateral steering");
        check(out[0] > 0f && out[1] < -0.1f, "steers forward-left away from zombie on right");

        boolean ignored = NavGuard.steerVector(
                0f, 0f, 1f, 0f,
                2, new float[]{3f, 2.5f}, new float[]{0.5f, -0.5f}, new float[]{3.04f, 2.55f},
                new boolean[]{true, false}, new boolean[]{false, true}, new boolean[]{false, false}, out);
        check(!ignored, "prone and behind-window zombies do not deflect steering");
    }
}
