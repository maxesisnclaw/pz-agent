package pzagent.action;

import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import zombie.characters.IsoPlayer;

import java.util.Map;

/**
 * sneak: the character's own crouch toggle ({@code IsoGameCharacter.setSneaking}, the one the game's crouch key and the
 * controller radial use). Sneaking lowers the noise the character makes and costs endurance while moving, so the runtime
 * only turns it on for open-ground movement with unalerted zombies at medium range.
 */
public final class SneakAction {
    private SneakAction() { }

    public static Map<String, Object> run(IsoPlayer player, Request request) {
        if (!request.has("enabled")) {
            throw ApiException.badRequest("'enabled' must be true or false");
        }
        boolean enabled = request.flag("enabled", false);
        boolean was = player.isSneaking();
        player.setSneaking(enabled);
        return Json.obj("accepted", true, "sneaking", player.isSneaking(), "wasSneaking", was);
    }
}
