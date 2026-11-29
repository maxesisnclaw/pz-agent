package pzagent.world;

import pzagent.http.ApiException;
import pzagent.json.Json;
import zombie.characters.IsoPlayer;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoObject;
import zombie.iso.IsoWorld;
import zombie.iso.objects.IsoTelevision;
import zombie.radio.ZomboidRadio;
import zombie.radio.devices.DeviceData;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/** Television sets near the player, addressed by "tv:x,y,z:index" keys, and the channels they can tune. */
public final class WorldTvs {
    private static final String PREFIX = "tv:";
    private static final String TELEVISION_CATEGORY = "Television";

    public record Found(String key, IsoTelevision tv, IsoGridSquare square) { }

    public record Channel(int frequency, String name) { }

    private WorldTvs() { }

    public static List<Found> near(IsoPlayer player, int radius) {
        List<Found> found = new ArrayList<>();
        for (IsoGridSquare square : Squares.around(player, radius)) {
            List<IsoObject> objects = square.getObjects();
            for (int index = 0; index < objects.size(); index++) {
                if (objects.get(index) instanceof IsoTelevision tv && tv.getDeviceData() != null) {
                    found.add(new Found(key(square, index), tv, square));
                }
            }
        }
        return found;
    }

    public static Found resolve(String key) {
        String[] parts = key.split(":");
        if (parts.length != 3 || !key.startsWith(PREFIX)) {
            throw ApiException.badRequest("malformed objectKey: " + key);
        }
        String[] xyz = parts[1].split(",");
        IsoGridSquare square = IsoWorld.instance.currentCell.getGridSquare(
                Integer.parseInt(xyz[0]), Integer.parseInt(xyz[1]), Integer.parseInt(xyz[2]));
        int index = Integer.parseInt(parts[2]);
        if (square != null && index < square.getObjects().size()
                && square.getObjects().get(index) instanceof IsoTelevision tv && tv.getDeviceData() != null) {
            return new Found(key, tv, square);
        }
        throw ApiException.notFound("object_not_found", "no television at " + key + " (moved or not loaded)");
    }

    /** Powered = running on a charged battery, or the tile has electricity (grid or generator). */
    public static boolean hasPower(DeviceData data) {
        return data.getIsBatteryPowered() ? data.getPower() > 0 : data.canBePoweredHere();
    }

    /** All television channels the game knows (frequency + name), ordered by frequency. */
    public static List<Channel> channels() {
        List<Channel> channels = new ArrayList<>();
        if (!ZomboidRadio.hasInstance()) {
            return channels;
        }
        for (Map.Entry<String, Map<Integer, String>> category : ZomboidRadio.getInstance().getFullChannelList().entrySet()) {
            if (TELEVISION_CATEGORY.equalsIgnoreCase(category.getKey())) {
                for (Map.Entry<Integer, String> channel : category.getValue().entrySet()) {
                    channels.add(new Channel(channel.getKey(), channel.getValue()));
                }
            }
        }
        channels.sort(java.util.Comparator.comparingInt(Channel::frequency));
        return channels;
    }

    public static String channelName(int frequency) {
        return ZomboidRadio.hasInstance() ? ZomboidRadio.getInstance().getChannelName(frequency) : null;
    }

    public static Map<String, Object> describe(IsoPlayer player, Found found, List<Channel> channels) {
        DeviceData data = found.tv().getDeviceData();
        List<Map<String, Object>> channelList = new ArrayList<>();
        for (Channel channel : channels) {
            channelList.add(Json.obj("frequency", channel.frequency(), "name", channel.name()));
        }
        return Json.obj(
                "objectKey", found.key(),
                "class", found.tv().getClass().getSimpleName(),
                "name", data.getDeviceName(),
                "x", found.square().getX(),
                "y", found.square().getY(),
                "z", found.square().getZ(),
                "distance", Round.two(Squares.distanceToSquare(player, found.square())),
                "on", data.getIsTurnedOn(),
                "powered", hasPower(data),
                "batteryPowered", data.getIsBatteryPowered(),
                "volume", Round.two(data.getDeviceVolume()),
                "frequency", data.getChannel(),
                "channelName", channelName(data.getChannel()),
                "minChannel", data.getMinChannelRange(),
                "maxChannel", data.getMaxChannelRange(),
                "channels", channelList);
    }

    private static String key(IsoGridSquare square, int index) {
        return PREFIX + square.getX() + "," + square.getY() + "," + square.getZ() + ":" + index;
    }
}
