package pzagent.game;

import pzagent.http.ApiException;
import pzagent.json.Json;
import zombie.GameWindow;
import zombie.characters.IsoPlayer;
import zombie.gameStates.IngameState;
import zombie.iso.IsoWorld;

/** Main-thread-only queries about which phase the game client is in. */
public final class GameSession {
    private GameSession() { }

    public static String stateName() {
        Object current = GameWindow.states == null ? null : GameWindow.states.current;
        return current == null ? "none" : current.getClass().getSimpleName();
    }

    public static boolean isIngame() {
        return GameWindow.states != null
                && GameWindow.states.current instanceof IngameState
                && IsoPlayer.hasInstance()
                && IsoPlayer.getInstance() != null
                && IsoWorld.instance != null
                && IsoWorld.instance.currentCell != null;
    }

    public static IsoPlayer requirePlayer() {
        if (!isIngame()) {
            throw new ApiException(409, "not_in_game", "local player is not in IngameState",
                    Json.obj("gameState", stateName()));
        }
        IsoPlayer player = IsoPlayer.getInstance();
        if (player.isDead()) {
            throw new ApiException(409, "player_dead", "local player is dead");
        }
        return player;
    }
}
