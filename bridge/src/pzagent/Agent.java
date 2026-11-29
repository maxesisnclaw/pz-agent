package pzagent;

import pzagent.http.BridgeServer;

import java.lang.instrument.Instrumentation;

/**
 * -javaagent entry point. Nothing here touches zombie.* classes: game objects are only reached through
 * {@link pzagent.game.GameThread} after the HTTP server is up.
 */
public final class Agent {
    private static final int PORT = 18799;

    private Agent() { }

    public static void premain(String args, Instrumentation instrumentation) {
        try {
            BridgeServer server = new BridgeServer(PORT);
            new Bridge().start(server);
            server.start();
            System.out.println("[pz-agent] bridge " + Bridge.VERSION + " listening on 127.0.0.1:" + PORT);
        } catch (Throwable t) {
            System.err.println("[pz-agent] failed to start: " + t);
            t.printStackTrace();
        }
    }
}
