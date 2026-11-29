package pzagent.action;

import pzagent.json.Json;
import zombie.characters.IsoPlayer;

import java.util.Map;

/** sit_rest: sit on the ground or stand back up, the same way the vanilla key binding does. */
public final class PostureAction {
    private PostureAction() { }

    public static Map<String, Object> run(IsoPlayer player, boolean sit) {
        boolean wasSitting = player.isSitOnGround();
        if (sit && !wasSitting) {
            TimedActions.clear(player);
            player.setAutoWalk(false);
            player.reportEvent("EventSitOnGround");
        } else if (!sit && wasSitting) {
            player.StopAllActionQueue();
            player.setVariable("forceGetUp", true);
        }
        return Json.obj("requested", sit ? "sit" : "stand", "wasSitting", wasSitting,
                "note", "posture changes after the animation; poll /state field 'sitting'");
    }
}
