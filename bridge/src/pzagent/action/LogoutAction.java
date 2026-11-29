package pzagent.action;

import pzagent.http.ApiException;
import pzagent.json.Json;
import zombie.GameWindow;
import zombie.characters.IsoPlayer;
import zombie.core.Core;
import zombie.gameStates.IngameState;
import zombie.network.GameClient;

import java.util.Map;

/**
 * safe_logout: asks the game for its own "exit to main menu" path (Core.exitToMenu sets Core.exiting;
 * IngameState then tears the session down and the client sends a normal disconnect to the server).
 * Works for a dead character too, so it only requires that a game session is running.
 */
public final class LogoutAction {
    private LogoutAction() { }

    public static Map<String, Object> run(WalkController walk) {
        if (!(GameWindow.states != null && GameWindow.states.current instanceof IngameState)) {
            throw ApiException.conflict("not_in_game", "no running game session to leave");
        }
        stopAliveCharacter(walk);
        boolean multiplayer = GameClient.client;
        Core.getInstance().exitToMenu();
        return Json.obj("requested", true, "multiplayer", multiplayer,
                "note", "poll /health until gameState == MainScreenState");
    }

    private static void stopAliveCharacter(WalkController walk) {
        IsoPlayer player = IsoPlayer.hasInstance() ? IsoPlayer.getInstance() : null;
        if (player != null && !player.isDead()) {
            walk.stop(player);
            TimedActions.clear(player);
        }
    }
}
