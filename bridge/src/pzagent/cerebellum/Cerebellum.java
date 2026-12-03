package pzagent.cerebellum;

import pzagent.game.GameSession;
import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import zombie.GameTime;
import zombie.GameWindow;
import zombie.ai.states.ClimbOverFenceState;
import zombie.ai.states.ClimbOverWallState;
import zombie.ai.states.ClimbThroughWindowState;
import zombie.characters.CharacterInputKeyBinding;
import zombie.characters.CharacterStat;
import zombie.characters.IsoPlayer;
import zombie.characters.component.CharacterInputComponent;
import zombie.core.Core;
import zombie.input.Mouse;
import zombie.iso.IsoCamera;
import zombie.iso.Vector2;

import java.lang.reflect.Field;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

/**
 * The 60 Hz cerebellum. The HTTP side only ever hands over an immutable {@link Intent} (and a release request); everything
 * else happens inside {@link BridgeInputComponent#frameStep()} on the game main thread, one call per rendered frame, right
 * before IsoPlayer.update() reads its inputs.
 */
public final class Cerebellum {
    public static final Cerebellum INSTANCE = new Cerebellum();

    private static final CharacterInputKeyBinding[] HUMAN_KEYS = {
        CharacterInputKeyBinding.Forward, CharacterInputKeyBinding.Backward, CharacterInputKeyBinding.Left,
        CharacterInputKeyBinding.Right, CharacterInputKeyBinding.Aim, CharacterInputKeyBinding.Attack,
        CharacterInputKeyBinding.Melee, CharacterInputKeyBinding.Run, CharacterInputKeyBinding.Sprint,
        CharacterInputKeyBinding.Interact, CharacterInputKeyBinding.Crouch, CharacterInputKeyBinding.ManualFloorAtk
    };

    final Telemetry tel = new Telemetry();
    final Combat combat = new Combat();
    final Navigator nav = new Navigator();
    final Threats threats = new Threats();

    // ---- HTTP -> frame ----
    private final AtomicReference<Intent> incoming = new AtomicReference<>();
    private final AtomicLong intentSeq = new AtomicLong();
    private volatile String releaseRequest;
    private volatile boolean wantInstalled;
    private volatile Runnable legacyStopper;

    // ---- main thread ----
    private BridgeInputComponent comp;
    private IsoPlayer installedFor;
    private volatile boolean permanentFault;
    private volatile String faultText = "";
    private volatile int faultCount;
    private Intent intent;
    private long leaseUntilNs;
    private long adoptedNs;
    private long frame;
    private long installedFrame;
    private String lastReleaseReason = "";
    private long lastReleaseFrame;
    private long lastReleaseMs;
    private boolean humanGuard = true;
    private float mouseThreshold = 8f;
    private int lastMx;
    private int lastMy;
    private boolean mouseBase;
    private int writtenMx = Integer.MIN_VALUE;
    private int writtenMy = Integer.MIN_VALUE;
    private float aimWx;
    private float aimWy;
    private boolean aimSet;
    private float prevAimWx;
    private float prevAimWy;
    private boolean prevAimSet;
    private float aimErrDeg;
    private final Vector2 scratch = new Vector2();
    private Field mouseX;
    private Field mouseY;
    private volatile boolean paused;
    private long humanTakeovers;
    private String navAnnounced = "";

    // ---- navigation guards (soak-v2-final gens 30 and 31) ----
    private boolean navBleedGuard = true;
    private boolean navThreatGuard = true;
    private String navOnThreat = NavGuard.ON_THREAT_STOP;
    private int navMaxDetours = 3;
    private boolean navDetourActive;
    private String navDetourMode = "";
    private int navDetours;
    private int navDetourCalmFrames;
    private int navBleedBase;
    private float navHealthBase;
    private final float[] navCos = new float[Threats.MAX];
    private final float[] navClosing = new float[Threats.MAX];
    private int navInterrupts;

    private Cerebellum() { }

    public void setLegacyStopper(Runnable stopper) {
        legacyStopper = stopper;
    }

    // ======================================================================================================
    // install / uninstall (main thread, called from the tick pump and from HTTP jobs)
    // ======================================================================================================

    /** Pump task, ~20 Hz on the main thread. */
    public void tick() {
        try {
            if (!GameSession.isIngame()) {
                comp = null;
                installedFor = null;
                return;
            }
            IsoPlayer player = IsoPlayer.getInstance();
            paused = GameTime.isGamePaused();
            if (paused && intent != null) {
                releaseOnMain("paused");
            }
            if (comp != null && comp.faulted()) {
                restoreOriginal(player, "faulted");
            }
            if (installedFor != player) {
                comp = null;
                resetSessionCounters();
            }
            if (wantInstalled && !permanentFault && comp == null) {
                install(player);
            }
        } catch (Throwable t) {
            tel.event(frame, "tick_error", String.valueOf(t));
        }
    }

    private void install(IsoPlayer player) {
        CharacterInputComponent current = player.tryGetECSComponent(CharacterInputComponent.class);
        if (current instanceof BridgeInputComponent existing) {
            comp = existing;
            installedFor = player;
            return;
        }
        if (current == null) {
            return;
        }
        BridgeInputComponent fresh = new BridgeInputComponent(current, this);
        player.setECSComponent(fresh);
        comp = fresh;
        installedFor = player;
        installedFrame = frame;
        tel.event(frame, "installed", "BridgeInputComponent replaced " + current.getClass().getSimpleName());
    }

    private void restoreOriginal(IsoPlayer player, String why) {
        BridgeInputComponent bridge = comp;
        comp = null;
        intent = null;
        if (bridge != null) {
            bridge.hand.armed = false;
            player.setECSComponent(bridge.original());
            tel.event(frame, "restored", "original input component back (" + why + ")");
        }
    }

    /** HTTP job on the main thread: install now (idempotent). */
    public Map<String, Object> installNow() {
        wantInstalled = true;
        IsoPlayer player = GameSession.requirePlayer();
        if (permanentFault) {
            throw ApiException.conflict("cerebellum_faulted", "the input component faulted earlier and stays out: " + faultText);
        }
        if (comp == null) {
            install(player);
        }
        return stateJson();
    }

    public Map<String, Object> uninstallNow() {
        wantInstalled = false;
        if (GameSession.isIngame()) {
            if (intent != null) {
                releaseOnMain("uninstall");
            }
            if (comp != null) {
                restoreOriginal(IsoPlayer.getInstance(), "uninstall");
            }
        }
        return stateJson();
    }

    void onComponentFault(Throwable t) {
        permanentFault = true;
        faultCount++;
        StringBuilder text = new StringBuilder(String.valueOf(t));
        StackTraceElement[] trace = t.getStackTrace();
        for (int i = 0; i < Math.min(4, trace.length); i++) {
            text.append(" @ ").append(trace[i]);
        }
        faultText = text.toString();
        System.err.println("[pz-agent][cerebellum] FAULT -> permanent pass-through: " + faultText);
        tel.event(frame, "fault", faultText);
        intent = null;
    }

    // ======================================================================================================
    // HTTP side
    // ======================================================================================================

    public Map<String, Object> submit(Request request) {
        Intent in = Intent.parse(request, intentSeq.incrementAndGet());
        IsoPlayer player = GameSession.requirePlayer();
        if (in.kind.equals(Intent.COMBAT) || in.kind.equals(Intent.NAVIGATE) || in.kind.equals(Intent.IDLE)) {
            wantInstalled = true;
            if (permanentFault) {
                throw ApiException.conflict("cerebellum_faulted", "the input component faulted earlier and stays out: " + faultText);
            }
            if (comp == null) {
                install(player);
            }
            if (comp == null) {
                throw ApiException.conflict("not_installed", "could not install the input component");
            }
        }
        if (humanGuard && !Intent.flag(in.params, "humanGuard", true)) {
            humanGuard = false;
            tel.event(frame, "human_guard_off", "disabled by the intent (verification only)");
        } else if (!humanGuard && Intent.flag(in.params, "humanGuard", true)) {
            humanGuard = true;
        }
        mouseThreshold = (float) Intent.num(in.params, "mouseThresholdPx", 8);
        incoming.set(in);
        return Json.obj("accepted", true, "seq", in.seq, "kind", in.kind, "stance", in.stance, "ttlMs", in.ttlMs,
                "note", "adopted on the next rendered frame; GET /ctl/state for the result");
    }

    public Map<String, Object> release(String reason) {
        releaseRequest = reason == null || reason.isEmpty() ? "release_requested" : reason;
        incoming.set(null);
        if (intent != null && GameSession.isIngame()) {
            // the main thread job that called us runs between frames: drop the hand right away
            releaseOnMain(releaseRequest);
            releaseRequest = null;
        }
        return stateJson();
    }

    // ======================================================================================================
    // 60 Hz
    // ======================================================================================================

    /** Allocation meter for the main thread (HotSpot only; absent on a JRE without jdk.management). */
    private static final class AllocMeter {
        private final com.sun.management.ThreadMXBean bean;

        private AllocMeter(com.sun.management.ThreadMXBean bean) {
            this.bean = bean;
        }

        static AllocMeter create() {
            try {
                java.lang.management.ThreadMXBean base = java.lang.management.ManagementFactory.getThreadMXBean();
                if (base instanceof com.sun.management.ThreadMXBean sun && sun.isThreadAllocatedMemorySupported()) {
                    sun.setThreadAllocatedMemoryEnabled(true);
                    return new AllocMeter(sun);
                }
            } catch (Throwable ignored) {
                // no meter: the numbers simply stay absent
            }
            return null;
        }

        long bytes() {
            return bean.getCurrentThreadAllocatedBytes();
        }
    }

    private AllocMeter meter;
    private boolean meterTried;
    private final long[] allocRing = new long[512];
    private long allocSamples;
    private long allocMax;

    void onFrame(BridgeInputComponent c) {
        if (!meterTried) {
            meterTried = true;
            meter = AllocMeter.create();
        }
        boolean sample = meter != null && (frame & 7) == 0;
        long before = sample ? meter.bytes() : 0L;
        try {
            onFrameBody(c);
        } finally {
            if (sample) {
                long delta = meter.bytes() - before;
                allocRing[(int) (allocSamples % allocRing.length)] = delta;
                allocSamples++;
                if (delta > allocMax) {
                    allocMax = delta;
                }
            }
        }
    }

    private void onFrameBody(BridgeInputComponent c) {
        if (c != comp) {
            c.hand.armed = false;
            return;
        }
        long t0 = System.nanoTime();
        frame++;
        Hand h = c.hand;
        IsoPlayer player = installedFor;
        if (player == null) {
            h.armed = false;
            return;
        }
        // measure how well last frame's aim point was honoured (engine forward direction vs. wanted direction)
        if (prevAimSet && h.armed) {
            Vector2 forward = player.getForwardDirection(scratch);
            float wx = prevAimWx - player.getX();
            float wy = prevAimWy - player.getY();
            float len = (float) Math.sqrt(wx * wx + wy * wy);
            float flen = (float) Math.sqrt(forward.x * forward.x + forward.y * forward.y);
            if (len > 0.05f && flen > 0.05f) {
                float cos = (wx * forward.x + wy * forward.y) / (len * flen);
                aimErrDeg = (float) Math.toDegrees(Math.acos(Math.max(-1f, Math.min(1f, cos))));
            }
        }
        prevAimSet = false;
        aimSet = false;

        String rr = releaseRequest;
        if (rr != null) {
            releaseRequest = null;
            releaseHand(h, rr);
        }
        Intent in = incoming.getAndSet(null);
        if (in != null) {
            adopt(in, player, h, t0);
        }
        if (intent == null) {
            h.armed = false;
            mouseBase = false;
            tel.recordFrame(System.nanoTime() - t0, 0, 0);
            return;
        }

        // ---- safety floor: human first, then pause, death, lease ----
        if (humanGuard && humanActive()) {
            humanTakeovers++;
            releaseHand(h, "human_takeover");
            tel.recordFrame(System.nanoTime() - t0, 0, 0);
            return;
        }
        if (GameTime.isGamePaused()) {
            releaseHand(h, "paused");
            return;
        }
        if (player.isDead()) {
            releaseHand(h, "dead");
            resetSessionCounters();
            return;
        }
        if (t0 > leaseUntilNs) {
            releaseHand(h, "lease_expired");
            tel.recordFrame(System.nanoTime() - t0, 0, 0);
            return;
        }
        if (player.getVehicle() != null || player.isAsleep() || player.isDraggingCorpse()) {
            h.clear();
            return;
        }
        if (player.isCurrentState(ClimbOverFenceState.instance()) || player.isCurrentState(ClimbThroughWindowState.instance())
                || player.isCurrentState(ClimbOverWallState.instance())) {
            h.clear();
            return;
        }

        threats.scan(player, t0, frame, 15f);
        long c0 = System.nanoTime();
        int flags = 0;
        long navSlice = 0;
        long combatSlice = 0;
        switch (intent.kind) {
            case Intent.COMBAT -> {
                flags = combat.step(this, player, h, threats, t0, frame, tel, 1f / 60f);
                combatSlice = System.nanoTime() - c0;
                if (combat.peelDone) {
                    combat.peelDone = false;
                    releaseHand(h, combat.fused && !Intent.PEEL_RETREAT.equals(intent.stance) ? "fuse_cleared" : "peeled");
                }
            }
            case Intent.NAVIGATE -> {
                if (navDetourActive) {
                    String hurt = navHurtGuard(player, frame);
                    if (hurt != null) {
                        navDetourActive = false;
                        navDetourMode = "";
                        nav.interrupt(hurt);
                        tel.event(frame, "nav_" + nav.status, nav.verb + ": " + nav.reason + " " + Json.stringify(nav.describe()));
                        releaseHand(h, "nav_" + nav.status);
                    } else {
                        if (NavGuard.ON_THREAT_FIGHT.equals(navDetourMode) && !canInlineFight(player)) {
                            navDetourMode = NavGuard.ON_THREAT_EVADE;
                            combat.peelDone = false;
                            combat.configure(Intent.inlineCombat(Intent.PEEL_RETREAT, Map.of("distance", 14)), player);
                            tel.event(frame, "nav_detour_switch", "fight_single -> evade");
                        }
                        flags = combat.step(this, player, h, threats, t0, frame, tel, 1f / 60f);
                        combatSlice = System.nanoTime() - c0;
                        boolean fightCleared = false;
                        if (NavGuard.ON_THREAT_FIGHT.equals(navDetourMode)) {
                            if (threats.standingCount == 0 && threats.nearestAny > 4.0f) {
                                navDetourCalmFrames++;
                                fightCleared = navDetourCalmFrames >= 30;
                            } else {
                                navDetourCalmFrames = 0;
                            }
                        }
                        if (combat.peelDone || fightCleared) {
                            combat.peelDone = false;
                            navDetourActive = false;
                            navDetourMode = "";
                            navDetourCalmFrames = 0;
                            h.clear();
                            boolean resumed = nav.begin(player, intent, t0);
                            tel.event(frame, "nav_detour_resume", intent.stance + " resumed=" + resumed + " detours=" + navDetours);
                            if (!resumed) {
                                tel.event(frame, "nav_failed", intent.stance + ": " + nav.reason + " " + Json.stringify(nav.describe()));
                                releaseHand(h, "nav_failed");
                            }
                        }
                    }
                } else {
                    h.clear();
                    String stop = navGuard(player, frame);
                    if ("blocked_by_zombies".equals(stop) && !NavGuard.ON_THREAT_STOP.equals(navOnThreat) && navDetours < navMaxDetours) {
                        navDetours++;
                        navDetourActive = true;
                        navDetourCalmFrames = 0;
                        combat.peelDone = false;
                        if (NavGuard.ON_THREAT_FIGHT.equals(navOnThreat) && canInlineFight(player)) {
                            navDetourMode = NavGuard.ON_THREAT_FIGHT;
                            combat.configure(Intent.inlineCombat(Intent.CLEAR_POCKET, Map.of("maxEngaged", 2, "staminaFloor", 0.25)), player);
                        } else {
                            navDetourMode = NavGuard.ON_THREAT_EVADE;
                            combat.configure(Intent.inlineCombat(Intent.PEEL_RETREAT, Map.of("distance", 14)), player);
                        }
                        tel.event(frame, "nav_detour_begin", intent.stance + " mode=" + navDetourMode + " #" + navDetours);
                        flags = combat.step(this, player, h, threats, t0, frame, tel, 1f / 60f);
                        combatSlice = System.nanoTime() - c0;
                    } else {
                        if (stop != null) {
                            nav.interrupt(stop);
                        } else {
                            nav.step(player, h, threats, t0, tel, frame);
                        }
                        navSlice = System.nanoTime() - c0;
                        if (!nav.active()) {
                            tel.event(frame, "nav_" + nav.status, nav.verb + ": " + nav.reason + " " + Json.stringify(nav.describe()));
                            releaseHand(h, "nav_" + nav.status);
                        }
                    }
                }
            }
            default -> h.clear();
        }
        if (h.armed && h.aim && aimSet) {
            writeMouse(player);
        }
        if (h.armed) {
            fillTrace(player, h, flags, t0);
        }
        long total = System.nanoTime() - t0;
        tel.recordFrame(total, combatSlice, navSlice);
        if (tel.overBudgetRun() >= 30 && !combat.degraded) {
            combat.degraded = true;
            tel.event(frame, "degraded", "frameStep over 3 ms for 30 frames: retreat look-ahead slowed down");
        }
    }

    /**
     * The two guards of a navigation order, run before every step of it. Fresh bleeding since the order was adopted ends the
     * walk at once as {@code bleed_new}: gen 30 walked eleven seconds into a house with a bitten neck losing 3.7 hp/s. Health
     * lost with no new wound ends it as {@code health_drop} (bridge 0.7.3: nothing bit the character — glass, a soiled
     * dressing, an illness or an overload - so the thinking layer is not sent hunting for a bite).
     * Two standing zombies within 4 tiles (ahead of the walk or closing in), or one within 2.2, end it as {@code blocked_by_zombies}:
     * gen 31 walked into a pack of seven with 4, 5 and 5-7 of them in view on the way. Only zombies the character can be reached by
     * are in {@link Threats} (walled-off ones and other floors are not), so a zombie behind the wall of the safehouse never trips it.
     * Returns the reason, or null.
     */
    private String navHurtGuard(IsoPlayer player, long frame) {
        if (navBleedGuard && frame % 3 == 0) {
            int bleeding = Combat.bleedingParts(player);
            float hp = player.getBodyDamage().getOverallBodyHealth();
            String why = NavGuard.hurtReason(bleeding, navBleedBase, hp, navHealthBase);
            if (why != null) {
                navInterrupts++;
                tel.event(frame, why, "navigate/" + intent.stance + ": bleeding/bitten parts " + navBleedBase + " -> " + bleeding
                        + ", health " + Math.round(navHealthBase) + " -> " + Math.round(hp)
                        + ("health_drop".equals(why) ? ": health fell with no new wound, walk interrupted" : ": walk interrupted"));
                return why;
            }
        }
        return null;
    }

    private boolean canInlineFight(IsoPlayer player) {
        if (threats.standingCount != 1) {
            return false;
        }
        float hp = player.getBodyDamage().getOverallBodyHealth();
        float end = player.getStats().get(zombie.characters.CharacterStat.ENDURANCE);
        if (hp < 65f || end < 0.30f) {
            return false;
        }
        zombie.inventory.InventoryItem primary = player.getPrimaryHandItem();
        if (!(primary instanceof zombie.inventory.types.HandWeapon weapon) || weapon.isRanged()) {
            return false;
        }
        return weapon.getCondition() > 0 && weapon.getMaxRange() >= 1.05f && weapon.getMaxDamage() >= 0.8f;
    }

    private String navGuard(IsoPlayer player, long frame) {
        String hurt = navHurtGuard(player, frame);
        if (hurt != null) {
            return hurt;
        }
        if (navThreatGuard && threats.n > 0 && nav.active()) {
            float px = player.getX();
            float py = player.getY();
            float hx = nav.headingX(px, py);
            float hy = nav.headingY(px, py);
            for (int i = 0; i < threats.n; i++) {
                float d = Math.max(0.05f, threats.dist[i]);
                float rx = threats.x[i] - px;
                float ry = threats.y[i] - py;
                navCos[i] = (hx != 0f || hy != 0f) ? (rx * hx + ry * hy) / d : 0f;
                navClosing[i] = -(threats.vx[i] * rx + threats.vy[i] * ry) / d;
            }
            int verdict = NavGuard.verdict(threats.n, threats.dist, navCos, navClosing, threats.prone, threats.crawling, threats.window, threats.climbing);
            if (verdict != NavGuard.CLEAR) {
                navInterrupts++;
                tel.event(frame, "nav_interrupted_threat", "navigate/" + intent.stance + ": " + (verdict == NavGuard.ONE_CLOSE
                        ? "a standing zombie within " + NavGuard.ONE_DIST + " tiles (nearest " + Math.round(threats.nearestStanding * 100f) / 100f + ")"
                        : "two or more standing zombies within " + NavGuard.PAIR_DIST + " tiles ahead or closing") + ": walk interrupted ("
                        + threats.standingCount + " standing, " + threats.liveCount + " live)");
                return "blocked_by_zombies";
            }
        }
        return null;
    }

    private boolean humanActive() {
        for (int i = 0; i < HUMAN_KEYS.length; i++) {
            if (HUMAN_KEYS[i].isKeyDown()) {
                return true;
            }
        }
        int mx = Mouse.getXA();
        int my = Mouse.getYA();
        if (mx == writtenMx && my == writtenMy) {
            return false;
        }
        boolean moved = mouseBase && Math.abs(mx - lastMx) + Math.abs(my - lastMy) > mouseThreshold;
        lastMx = mx;
        lastMy = my;
        mouseBase = true;
        return moved;
    }

    private void adopt(Intent in, IsoPlayer player, Hand h, long nowNs) {
        long ttlNs = in.ttlMs * 1_000_000L;
        if (intent != null && intent.sameShape(in)) {
            leaseUntilNs = nowNs + ttlNs;
            return;
        }
        Runnable stopper = legacyStopper;
        if (stopper != null && !in.kind.equals(Intent.IDLE)) {
            try {
                stopper.run();
            } catch (RuntimeException e) {
                tel.event(frame, "legacy_stop_failed", String.valueOf(e));
            }
        }
        intent = in;
        leaseUntilNs = nowNs + ttlNs;
        adoptedNs = nowNs;
        h.clear();
        h.armed = true;
        mouseBase = false;
        aimErrDeg = 0f;
        nav.reset();
        combat.peelDone = false;
        navDetourActive = false;
        navDetourMode = "";
        navDetours = 0;
        navDetourCalmFrames = 0;
        switch (in.kind) {
            case Intent.COMBAT -> {
                combat.configure(in, player);
                tel.event(frame, "intent", "combat/" + in.stance + " ttl " + in.ttlMs + " ms");
            }
            case Intent.NAVIGATE -> {
                navBleedGuard = Intent.flag(in.params, "bleedGuard", true);
                navThreatGuard = Intent.flag(in.params, "threatGuard", true);
                navOnThreat = NavGuard.normalizeOnThreat(Intent.text(in.params, "onThreat", ""), in.stance);
                navMaxDetours = (int) Math.max(0, Math.min(8, Intent.num(in.params, "maxDetours", 3)));
                navBleedBase = Combat.bleedingParts(player);
                navHealthBase = player.getBodyDamage().getOverallBodyHealth();
                boolean ok = nav.begin(player, in, nowNs);
                tel.event(frame, "intent", "navigate/" + in.stance + " plan=" + (ok ? "started" : nav.reason));
                if (!ok) {
                    tel.event(frame, "nav_failed", in.stance + ": " + nav.reason + " " + Json.stringify(nav.describe()));
                    releaseHand(h, "nav_failed");
                }
            }
            default -> tel.event(frame, "intent", "idle ttl " + in.ttlMs + " ms");
        }
    }

    private void resetSessionCounters() {
        navInterrupts = 0;
        humanTakeovers = 0;
        navDetours = 0;
        navDetourActive = false;
        navDetourMode = "";
        navDetourCalmFrames = 0;
    }

    /** Between frames (HTTP job on the main thread): drop the hand without waiting for the next frameStep. */
    private void releaseOnMain(String reason) {
        if (comp != null) {
            releaseHand(comp.hand, reason);
        } else {
            intent = null;
        }
    }

    private void releaseHand(Hand h, String reason) {
        if (intent != null || h.armed) {
            tel.event(frame, "release", reason);
        }
        h.clear();
        h.armed = false;
        if (nav.active()) {
            nav.stop(reason);
        }
        intent = null;
        lastReleaseReason = reason;
        lastReleaseFrame = frame;
        lastReleaseMs = System.currentTimeMillis();
        mouseBase = false;
    }

    // ======================================================================================================
    // aiming
    // ======================================================================================================

    /** Called by the brain while hand.aim is set: the world point the virtual cursor must sit on. */
    void aimAt(float wx, float wy) {
        aimWx = wx;
        aimWy = wy;
        aimSet = true;
    }

    /**
     * Writes zombie.input.Mouse.x/y (the engine rebuilds the aim vector from them every frame; the next Mouse.update() puts the
     * real cursor back, so no cleanup is needed). Inverse of IsoUtils.XToIso/YToIso.
     */
    private void writeMouse(IsoPlayer player) {
        if (mouseX == null) {
            try {
                mouseX = Mouse.class.getDeclaredField("x");
                mouseY = Mouse.class.getDeclaredField("y");
                mouseX.setAccessible(true);
                mouseY.setAccessible(true);
            } catch (ReflectiveOperationException e) {
                throw new IllegalStateException("Mouse.x/y not reachable: " + e, e);
            }
        }
        float ox = player.getX();
        float oy = player.getY();
        float dx = aimWx - ox;
        float dy = aimWy - oy;
        float dist = (float) Math.sqrt(dx * dx + dy * dy);
        if (dist < 1e-3f) {
            return;
        }
        float reference = Math.max(1.5f, Math.min(8f, dist));
        float wx = ox + dx / dist * reference;
        float wy = oy + dy / dist * reference;
        int index = player.getIndex();
        float zA = player.getAimOriginPosZ();
        float sx = 64f * (wx - wy);
        float sy = 32f * (wx + wy - 6f * zA);
        float zoom = Core.getInstance().getZoom(index);
        int mx = Math.round((sx - IsoCamera.getOffX(index)) / zoom);
        int my = Math.round((sy - IsoCamera.getOffY(index)) / zoom);
        try {
            synchronized (Mouse.class) {
                mouseX.setInt(null, mx);
                mouseY.setInt(null, my);
            }
        } catch (IllegalAccessException e) {
            throw new IllegalStateException(e);
        }
        writtenMx = mx;
        writtenMy = my;
        prevAimWx = aimWx;
        prevAimWy = aimWy;
        prevAimSet = true;
    }

    // ======================================================================================================
    // trace
    // ======================================================================================================

    private void fillTrace(IsoPlayer player, Hand h, int flags, long nowNs) {
        float[] r = tel.traceRow;
        Vector2 fwd = player.getForwardDirection(scratch);
        r[0] = frame;
        r[1] = (nowNs - adoptedNs) / 1_000_000f;
        r[2] = player.getX();
        r[3] = player.getY();
        r[4] = fwd.x;
        r[5] = fwd.y;
        r[6] = aimErrDeg;
        int ti = combat.targetId >= 0 && intent != null && Intent.COMBAT.equals(intent.kind) ? threats.indexOfId(combat.targetId) : -1;
        r[7] = combat.targetId;
        r[8] = ti >= 0 ? threats.dist[ti] : -1f;
        r[9] = ti >= 0 ? player.getDotWithForwardDirection(threats.x[ti], threats.y[ti]) : 0f;
        r[10] = combat.phase;
        int bits = flags;
        if (h.aim) {
            bits |= Combat.F_AIM;
        }
        if (h.melee) {
            bits |= Combat.F_MELEE;
        }
        if (h.attack) {
            bits |= Combat.F_ATTACK;
        }
        if (h.manualFloorAtk) {
            bits |= Combat.F_FLOOR;
        }
        if (h.move) {
            bits |= Combat.F_MOVE;
        }
        if (player.isAttackStarted()) {
            bits |= Combat.F_SWINGING;
        }
        r[11] = bits;
        r[12] = h.moveX;
        r[13] = h.moveY;
        r[14] = threats.standingCount;
        r[15] = threats.proneCount;
        r[16] = threats.nearestStanding == Float.POSITIVE_INFINITY ? -1f : threats.nearestStanding;
        r[17] = player.getBodyDamage().getOverallBodyHealth();
        r[18] = player.getStats().get(CharacterStat.ENDURANCE);
        r[19] = player.getZombieKills();
        r[20] = combat.predVeto;
        r[21] = combat.leadFires;
        boolean navOn = intent != null && Intent.NAVIGATE.equals(intent.kind) || nav.active();
        r[22] = navOn ? nav.curWx : 0f;
        r[23] = navOn ? nav.curWy : 0f;
        r[24] = navOn ? nav.curIdx : -1f;
        if (ti >= 0 && threats.dist[ti] > 1e-3f) {
            r[25] = (fwd.x * (threats.x[ti] - player.getX()) + fwd.y * (threats.y[ti] - player.getY())) / threats.dist[ti];
        } else {
            r[25] = 0f;
        }
        r[26] = player.getZ();
        r[27] = navOn ? nav.curWz : 0f;
        tel.traceCommit();
    }

    // ======================================================================================================
    // reports
    // ======================================================================================================

    public Map<String, Object> stateJson() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("version", "0.7.10");
        out.put("installed", comp != null);
        out.put("armed", comp != null && comp.hand.armed);
        out.put("faulted", permanentFault);
        out.put("faultText", faultText);
        out.put("faults", faultCount);
        out.put("paused", paused);
        out.put("frame", frame);
        out.put("humanGuard", humanGuard);
        out.put("humanTakeovers", humanTakeovers);
        Intent in = intent;
        out.put("intent", in == null ? null : in.toJson());
        out.put("leaseRemainingMs", in == null ? 0 : Math.max(0, (leaseUntilNs - System.nanoTime()) / 1_000_000L));
        out.put("lastRelease", Json.obj("reason", lastReleaseReason, "frame", lastReleaseFrame, "atMs", lastReleaseMs));
        out.put("fps", Math.round(GameWindow.averageFPS * 10.0) / 10.0);
        Map<String, Object> pocket = new LinkedHashMap<>();
        pocket.put("tracked", threats.n);
        pocket.put("standing", threats.standingCount);
        pocket.put("prone", threats.proneCount);
        // zombies with no open line (a solid wall / shut door) are not in the pocket at all; live = standing and close or closing in
        pocket.put("walled", threats.walledCount);
        pocket.put("live", threats.liveCount);
        pocket.put("active", threats.activeCount());
        pocket.put("nearestStanding", threats.nearestStanding == Float.POSITIVE_INFINITY ? null
                : (Object) (Math.round(threats.nearestStanding * 100.0) / 100.0));
        List<Object> near = new ArrayList<>();
        for (int i = 0; i < Math.min(6, threats.n); i++) {
            near.add(Json.obj("id", threats.id[i], "x", Math.round(threats.x[i] * 100.0) / 100.0,
                    "y", Math.round(threats.y[i] * 100.0) / 100.0, "dist", Math.round(threats.dist[i] * 100.0) / 100.0,
                    "prone", threats.prone[i], "crawling", threats.crawling[i], "climbing", threats.climbing[i],
                    "steppedOn", threats.steppedOn[i], "live", threats.live[i], "speedType", threats.zombie[i].speedType,
                    "vx", Math.round(threats.vx[i] * 100.0) / 100.0, "vy", Math.round(threats.vy[i] * 100.0) / 100.0));
        }
        pocket.put("zombies", near);
        out.put("pocket", pocket);
        out.put("combat", combat.stats());
        out.put("navigator", nav.describe());
        out.put("navGuard", Json.obj("bleed", navBleedGuard, "threat", navThreatGuard, "interrupts", navInterrupts,
                "onThreat", navOnThreat, "detourActive", navDetourActive, "detourMode", navDetourMode, "detours", navDetours));
        out.put("aimErrDeg", Math.round(aimErrDeg * 10.0) / 10.0);
        out.put("events", tel.eventsSince(Math.max(0, tel.eventSeq() - 24), 24));
        out.put("eventSeq", tel.eventSeq());
        out.put("traceFrames", tel.traceCount());
        return out;
    }

    public Map<String, Object> events(long since) {
        return Json.obj("events", tel.eventsSince(since, 200), "eventSeq", tel.eventSeq());
    }

    public Map<String, Object> trace(int since, int limit) {
        return tel.traceJson(since, Math.max(1, Math.min(3000, limit)));
    }

    public Map<String, Object> navPlan() {
        Map<String, Object> out = nav.planJson();
        out.put("trail", nav.trail());
        return out;
    }

    public Map<String, Object> perf() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.putAll(tel.perfJson());
        out.put("faults", faultCount);
        out.put("faulted", permanentFault);
        out.put("degraded", combat.degraded);
        out.put("fps", Math.round(GameWindow.averageFPS * 10.0) / 10.0);
        out.put("queries", tel.queryJson());
        out.put("allocBytesPerFrame", allocJson());
        out.put("installedFrame", installedFrame);
        return out;
    }

    private Map<String, Object> allocJson() {
        Map<String, Object> out = new LinkedHashMap<>();
        if (meter == null) {
            out.put("available", false);
            return out;
        }
        int n = (int) Math.min(allocSamples, allocRing.length);
        long[] copy = java.util.Arrays.copyOf(allocRing, n);
        java.util.Arrays.sort(copy);
        long zero = 0;
        double sum = 0;
        for (long v : copy) {
            if (v == 0) {
                zero++;
            }
            sum += v;
        }
        out.put("available", true);
        out.put("samples", allocSamples);
        out.put("windowSamples", n);
        out.put("zeroAllocFramesInWindow", zero);
        out.put("avg", n == 0 ? 0 : Math.round(sum / n * 10.0) / 10.0);
        out.put("p50", n == 0 ? 0 : copy[n / 2]);
        out.put("p99", n == 0 ? 0 : copy[Math.min(n - 1, (int) (n * 0.99))]);
        out.put("maxEver", allocMax);
        return out;
    }

    public void recordQuery(String name, double ms) {
        tel.recordQuery(name, ms);
    }

    public Map<String, Object> navLast() {
        return nav.describe();
    }

    /** For /health. */
    public Map<String, Object> healthJson() {
        return Json.obj("installed", comp != null, "armed", comp != null && comp.hand.armed, "faults", faultCount);
    }

    public void resetTrace() {
        // the ring simply keeps running; callers read from a remembered offset
        tel.event(frame, "trace_mark", "frames=" + tel.traceCount());
    }
}
