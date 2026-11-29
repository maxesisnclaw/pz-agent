package pzagent.action;

import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import zombie.characters.IsoPlayer;
import zombie.chat.ChatManager;
import zombie.network.chat.ChatType;

import java.util.Map;

/** chat and emote: the same Java entry points the vanilla chat window and emote wheel use. */
public final class SocialActions {
    private SocialActions() { }

    public static Map<String, Object> chat(Request request) {
        String channel = request.string("channel", "all").toLowerCase();
        String text = request.requireString("text");
        ChatType type = switch (channel) {
            case "all", "general" -> ChatType.general;
            case "say" -> ChatType.say;
            case "shout" -> ChatType.shout;
            default -> throw ApiException.badRequest("channel must be all|say|shout");
        };
        ChatManager manager = ChatManager.getInstance();
        if (!manager.isPlayerCanUseChat(type)) {
            throw ApiException.conflict("chat_unavailable", "chat channel '" + channel + "' is not usable now");
        }
        manager.sendMessageToChat(type, text);
        return Json.obj("channel", channel, "chatType", type.name(), "text", text);
    }

    public static Map<String, Object> emote(IsoPlayer player, Request request) {
        String name = request.requireString("name");
        player.playEmote(name);
        return Json.obj("emote", name);
    }
}
