package pzagent.perception;

import pzagent.json.Json;
import pzagent.world.Squares;
import pzagent.world.WorldTvs;
import zombie.characters.IsoPlayer;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;

/** Builds the GET /nearby/tvs document (main thread only). */
public final class TvsReport {
    private TvsReport() { }

    public static Map<String, Object> build(IsoPlayer player, int radius) {
        List<WorldTvs.Found> found = WorldTvs.near(player, radius);
        found.sort(Comparator.comparingDouble(item -> Squares.distanceToSquare(player, item.square())));
        List<WorldTvs.Channel> channels = WorldTvs.channels();
        List<Map<String, Object>> tvs = new ArrayList<>();
        for (WorldTvs.Found item : found) {
            tvs.add(WorldTvs.describe(player, item, channels));
        }
        return Json.obj("radius", radius, "count", tvs.size(), "tvs", tvs);
    }
}
