package pzagent.game;

import pzagent.json.Json;
import zombie.GameWindow;
import zombie.characters.IsoPlayer;
import zombie.core.Core;
import zombie.network.GameClient;

import java.util.Map;

/** Immutable game/connection status captured on the main thread so /health never has to touch game objects. */
public record Health(String gameState, boolean inGame, String gameVersion, boolean clientMode, boolean connected,
                     String serverIp, int serverPort, String serverName, String username,
                     boolean serverDisconnected, String kickReason, boolean playerDead, int zombieKills) {

    public static final Health UNKNOWN = new Health("unknown", false, null, false, false,
            null, 0, null, null, false, null, false, 0);

    /** Main thread only. */
    public static Health capture() {
        IsoPlayer player = IsoPlayer.hasInstance() ? IsoPlayer.getInstance() : null;
        return new Health(
                GameSession.stateName(),
                GameSession.isIngame(),
                Core.getInstance().getGameAndBuildVersion(),
                GameClient.client,
                GameClient.client && GameClient.connection != null,
                GameClient.ip,
                GameClient.port,
                GameClient.serverName,
                GameClient.username,
                GameWindow.serverDisconnected,
                GameWindow.kickReason,
                player != null && player.isDead(),
                player == null ? 0 : player.getZombieKills());
    }

    public Map<String, Object> connectionJson() {
        return Json.obj(
                "multiplayer", clientMode,
                "connected", connected,
                "serverIp", serverIp,
                "serverPort", serverPort,
                "serverName", serverName,
                "username", username,
                "serverDisconnected", serverDisconnected,
                "disconnectReason", kickReason);
    }
}
