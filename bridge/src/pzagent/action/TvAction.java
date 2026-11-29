package pzagent.action;

import pzagent.game.Lua;
import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.world.WorldTvs;
import se.krka.kahlua.vm.KahluaTable;
import zombie.characters.IsoPlayer;
import zombie.radio.devices.DeviceData;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * POST /action/tv: switch a television on/off, set its volume and tune a channel with the vanilla ISRadioAction
 * timed action (modes ToggleOnOff / SetChannel / SetVolume), after walking next to the set.
 */
public final class TvAction {
    private TvAction() { }

    public static Map<String, Object> run(IsoPlayer player, Request request) {
        WorldTvs.Found found = WorldTvs.resolve(request.requireString("objectKey"));
        DeviceData data = found.tv().getDeviceData();
        boolean currentlyOn = data.getIsTurnedOn();
        boolean wantOn = request.has("power") ? request.flag("power", currentlyOn) : currentlyOn;
        Float volume = null;
        if (request.has("volume")) {
            double raw = request.requireNumber("volume");
            if (raw < 0 || raw > 1) {
                throw ApiException.badRequest("'volume' must be between 0 and 1");
            }
            volume = (float) raw;
        }
        WorldTvs.Channel channel = request.has("channel") ? resolveChannel(request.string("channel", "")) : null;
        boolean touchesState = wantOn != currentlyOn || volume != null || channel != null;
        if (!touchesState) {
            return Json.obj("accepted", false, "note", "nothing to change", "on", currentlyOn,
                    "frequency", data.getChannel(), "volume", data.getDeviceVolume());
        }
        if (wantOn && !WorldTvs.hasPower(data)) {
            throw ApiException.conflict("no_power", "the television has no electricity (grid off, no generator, no battery)");
        }
        if (!wantOn && (volume != null || channel != null)) {
            throw ApiException.badRequest("volume/channel cannot be set while switching the television off");
        }
        if (!Lua.truthy(Lua.call("luautils", "walkAdjObject", player, found.tv(), true, true))) {
            throw ApiException.conflict("unreachable", "no free tile next to " + found.key());
        }

        List<Map<String, Object>> queued = new ArrayList<>();
        boolean accepted = true;
        if (wantOn != currentlyOn) {
            accepted &= queue(player, found, "ToggleOnOff", null, queued);
        }
        if (wantOn && channel != null && channel.frequency() != data.getChannel()) {
            accepted &= queue(player, found, "SetChannel", channel.frequency(), queued);
        }
        if (wantOn && volume != null) {
            accepted &= queue(player, found, "SetVolume", volume, queued);
        }
        return Json.obj("accepted", accepted, "queued", queued,
                "expected", Json.obj("on", wantOn,
                        "frequency", channel != null ? channel.frequency() : data.getChannel(),
                        "volume", volume != null ? volume : data.getDeviceVolume()));
    }

    private static boolean queue(IsoPlayer player, WorldTvs.Found found, String mode, Object secondary, List<Map<String, Object>> queued) {
        KahluaTable action = TimedActions.newAction("ISRadioAction", mode, player, found.tv(), secondary);
        boolean accepted = TimedActions.enqueue(action);
        queued.add(Json.obj("type", "ISRadioAction", "mode", mode, "objectKey", found.key()));
        return accepted;
    }

    /** A channel by frequency ("203") or by name; a name matches exactly first, then as a case-insensitive fragment. */
    private static WorldTvs.Channel resolveChannel(String wanted) {
        List<WorldTvs.Channel> channels = WorldTvs.channels();
        String needle = wanted.trim().toLowerCase(Locale.ROOT);
        for (WorldTvs.Channel channel : channels) {
            if (String.valueOf(channel.frequency()).equals(needle) || channel.name().toLowerCase(Locale.ROOT).equals(needle)) {
                return channel;
            }
        }
        for (WorldTvs.Channel channel : channels) {
            if (!needle.isEmpty() && channel.name().toLowerCase(Locale.ROOT).contains(needle)) {
                return channel;
            }
        }
        List<String> names = new ArrayList<>();
        for (WorldTvs.Channel channel : channels) {
            names.add(channel.frequency() + " " + channel.name());
        }
        throw new ApiException(404, "channel_not_found", "no television channel matches '" + wanted + "'",
                Json.obj("available", names));
    }
}
