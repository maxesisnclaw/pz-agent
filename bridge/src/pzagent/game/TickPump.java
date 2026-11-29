package pzagent.game;

import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Supplier;

/**
 * Heartbeat on the game main thread. A daemon thread queues at most one tick job at a time through
 * MainThread's invoke queue; the job runs the registered tasks, refreshes the Health snapshot and
 * advances stateSeq whenever the observable-state digest changes.
 */
public final class TickPump {
    private static final long POLL_MS = 50;
    private static final long STARTUP_DELAY_MS = 3000;

    private final List<Runnable> tasks = new CopyOnWriteArrayList<>();
    private final AtomicBoolean tickQueued = new AtomicBoolean();
    private final Supplier<String> stateDigest;

    private volatile Health health = Health.UNKNOWN;
    private volatile long tick;
    private volatile long stateSeq;
    private volatile long lastTickMs;
    private String lastDigest = "";

    public TickPump(Supplier<String> stateDigest) {
        this.stateDigest = stateDigest;
    }

    public void everyTick(Runnable task) {
        tasks.add(task);
    }

    public void start() {
        Thread thread = new Thread(this::pollLoop, "pz-agent-tick-pump");
        thread.setDaemon(true);
        thread.start();
    }

    public Health health() {
        return health;
    }

    public long tick() {
        return tick;
    }

    public long stateSeq() {
        return stateSeq;
    }

    public long msSinceLastTick() {
        return lastTickMs == 0 ? -1 : System.currentTimeMillis() - lastTickMs;
    }

    private void pollLoop() {
        try {
            // Let the game's own bootstrap finish before the first zombie.* class is touched from this agent.
            Thread.sleep(STARTUP_DELAY_MS);
        } catch (InterruptedException e) {
            return;
        }
        while (true) {
            try {
                Thread.sleep(POLL_MS);
                if (GameThread.ready() && tickQueued.compareAndSet(false, true)) {
                    GameThread.post(this::onGameThread);
                }
            } catch (InterruptedException e) {
                return;
            } catch (Throwable t) {
                tickQueued.set(false);
            }
        }
    }

    private void onGameThread() {
        try {
            tick++;
            lastTickMs = System.currentTimeMillis();
            for (Runnable task : tasks) {
                runIsolated(task);
            }
            health = Health.capture();
            advanceStateSeq();
        } catch (Throwable t) {
            System.err.println("[pz-agent] tick failed: " + t);
        } finally {
            tickQueued.set(false);
        }
    }

    private void advanceStateSeq() {
        String digest = stateDigest.get();
        if (!digest.equals(lastDigest)) {
            lastDigest = digest;
            stateSeq++;
        }
    }

    private static void runIsolated(Runnable task) {
        try {
            task.run();
        } catch (Throwable t) {
            System.err.println("[pz-agent] tick task failed: " + t);
        }
    }
}
