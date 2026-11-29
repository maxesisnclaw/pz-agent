package pzagent.game;

import pzagent.http.ApiException;
import zombie.MainThread;

import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;

/** The only door from HTTP threads into game objects: jobs run inside MainThread's own invoke queue. */
public final class GameThread {
    private static final long JOB_TIMEOUT_MS = 5000;

    private GameThread() { }

    public static boolean ready() {
        return MainThread.isRunning() && MainThread.mainThread != null && MainThread.mainThread.isAlive();
    }

    public static boolean onGameThread() {
        return Thread.currentThread() == MainThread.mainThread;
    }

    /** Fire-and-forget; MainThread runs the job inline when it is not initialised, so callers must check ready(). */
    public static void post(Runnable job) {
        MainThread.queueInvokeOnMainThread(job);
    }

    public static <T> T call(Callable<T> job) throws Exception {
        if (!ready()) {
            throw new ApiException(503, "main_thread_not_ready", "game main thread is not running");
        }
        if (onGameThread()) {
            return job.call();
        }
        CompletableFuture<T> result = new CompletableFuture<>();
        AtomicBoolean abandoned = new AtomicBoolean();
        post(() -> runJob(job, result, abandoned));
        return await(result, abandoned);
    }

    /** Like call(), but fails with 409 unless the local player is in IngameState; the job receives no state. */
    public static <T> T callInGame(Callable<T> job) throws Exception {
        return call(() -> {
            GameSession.requirePlayer();
            return job.call();
        });
    }

    private static <T> void runJob(Callable<T> job, CompletableFuture<T> result, AtomicBoolean abandoned) {
        if (abandoned.get()) {
            return;
        }
        try {
            result.complete(job.call());
        } catch (Throwable t) {
            result.completeExceptionally(t);
        }
    }

    private static <T> T await(CompletableFuture<T> result, AtomicBoolean abandoned) throws Exception {
        try {
            return result.get(JOB_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (TimeoutException e) {
            abandoned.set(true);
            throw new ApiException(504, "main_thread_timeout",
                    "game main thread did not run the job within " + JOB_TIMEOUT_MS + "ms");
        } catch (ExecutionException e) {
            if (e.getCause() instanceof Exception cause) {
                throw cause;
            }
            throw e;
        }
    }
}
