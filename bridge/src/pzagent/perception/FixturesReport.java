package pzagent.perception;

import pzagent.json.Json;
import pzagent.world.Round;
import pzagent.world.Squares;
import zombie.characters.IsoPlayer;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoObject;
import zombie.iso.objects.IsoBarbecue;
import zombie.iso.objects.IsoClothingDryer;
import zombie.iso.objects.IsoClothingWasher;
import zombie.iso.objects.IsoCombinationWasherDryer;
import zombie.iso.objects.IsoFireplace;
import zombie.iso.objects.IsoGenerator;
import zombie.iso.objects.IsoLightSwitch;
import zombie.iso.objects.IsoStove;
import zombie.iso.objects.IsoWorldInventoryObject;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Builds the GET /nearby/fixtures document (main thread only): the non-container, functional furniture of the player's
 * own floor within a radius - water sources (sink, toilet, bath, rain barrel), stoves, fireplaces and barbecues, light
 * switches, washers and dryers, generators. Read-only: it never touches an object. The coordinates are the exact tile
 * a {@code discover_interactions(world: x,y)} call can open.
 */
public final class FixturesReport {
    /** Hard cap on the returned entries (nearest first). */
    static final int MAX_FIXTURES = 12;

    private FixturesReport() { }

    private record Fixture(String kind, String name, String state, IsoGridSquare square, double distance) { }

    public static Map<String, Object> build(IsoPlayer player, int radius) {
        List<Fixture> found = new ArrayList<>();
        for (IsoGridSquare square : Squares.around(player, radius)) {
            List<IsoObject> objects = square.getObjects();
            for (int index = 0; index < objects.size(); index++) {
                IsoObject object = objects.get(index);
                if (object == null || object instanceof IsoWorldInventoryObject) {
                    continue;
                }
                Fixture fixture = classify(player, object, square);
                if (fixture != null) {
                    found.add(fixture);
                }
            }
        }
        found.sort(Comparator.comparingDouble(Fixture::distance));
        List<Fixture> kept = new ArrayList<>();
        Map<String, Integer> perKind = new HashMap<>();
        for (Fixture candidate : found) {
            if (!duplicate(kept, candidate) && perKind.merge(candidate.kind(), 1, Integer::sum) <= maxOfKind(candidate.kind())) {
                kept.add(candidate);
                if (kept.size() >= MAX_FIXTURES) {
                    break;
                }
            }
        }
        List<Map<String, Object>> fixtures = new ArrayList<>();
        for (Fixture fixture : kept) {
            fixtures.add(Json.obj(
                    "kind", fixture.kind(),
                    "name", fixture.name(),
                    "x", fixture.square().getX(),
                    "y", fixture.square().getY(),
                    "z", fixture.square().getZ(),
                    "distance", Round.two(fixture.distance()),
                    "state", fixture.state()));
        }
        return Json.obj("radius", radius, "count", fixtures.size(), "fixtures", fixtures);
    }

    /** A house has a switch at every door: the nearest few are enough, the rest of the list stays for water, stoves, machines. */
    private static int maxOfKind(String kind) {
        return "light_switch".equals(kind) ? 3 : 4;
    }

    /** One piece of furniture is often several neighbouring tiles of the same sprite set: keep the nearest tile only. */
    private static boolean duplicate(List<Fixture> kept, Fixture candidate) {
        for (Fixture other : kept) {
            if (other.kind().equals(candidate.kind()) && other.name().equals(candidate.name())
                    && Math.abs(other.square().getX() - candidate.square().getX()) <= 1
                    && Math.abs(other.square().getY() - candidate.square().getY()) <= 1) {
                return true;
            }
        }
        return false;
    }

    private static Fixture classify(IsoPlayer player, IsoObject object, IsoGridSquare square) {
        double distance = Squares.distanceToSquare(player, square);
        String name = nameOf(object);
        if (object instanceof IsoStove stove) {
            String state = stove.isBroken() ? "坏了" : stove.Activated() ? "开着" : "关着";
            return new Fixture("stove", name, state, square, distance);
        }
        if (object instanceof IsoFireplace fireplace) {
            return new Fixture("fireplace", name, burning(fireplace.isLit(), fireplace.getFuelAmount()), square, distance);
        }
        if (object instanceof IsoBarbecue barbecue) {
            return new Fixture("fireplace", name, burning(barbecue.isLit(), barbecue.getFuelAmount()), square, distance);
        }
        if (object instanceof IsoLightSwitch light) {
            if (light.streetLight) {
                return null;
            }
            String state = light.isActivated() ? "亮着" : "灭着";
            return new Fixture("light_switch", name, light.canSwitchLight() ? state : state + "，没电或没灯泡", square, distance);
        }
        if (object instanceof IsoClothingWasher washer) {
            return new Fixture("washer", name, washer.isActivated() ? "运转中" : "停着", square, distance);
        }
        if (object instanceof IsoCombinationWasherDryer combo) {
            return new Fixture("washer", name, combo.isActivated() ? "运转中" : "停着", square, distance);
        }
        if (object instanceof IsoClothingDryer dryer) {
            return new Fixture("dryer", name, dryer.isActivated() ? "运转中" : "停着", square, distance);
        }
        if (object instanceof IsoGenerator generator) {
            String state = (generator.isActivated() ? "运转中" : "停着") + "，油量 " + Math.round(generator.getFuelPercentage()) + "%";
            return new Fixture("generator", name, state, square, distance);
        }
        if (object.hasWater()) {
            return new Fixture("water", name, waterState(object), square, distance);
        }
        return null;
    }

    private static String burning(boolean lit, int fuel) {
        return (lit ? "烧着" : "没点") + (fuel > 0 ? "，有燃料" : "，没燃料");
    }

    private static String waterState(IsoObject object) {
        float capacity = object.getFluidCapacity();
        // mains plumbing reports a 10000 litre tank: not a number worth showing
        if (capacity > 0 && capacity < 1000) {
            return "有水 " + Math.round(object.getFluidAmount() * 10) / 10.0 + "/" + Math.round(capacity * 10) / 10.0;
        }
        return "有水";
    }

    private static String nameOf(IsoObject object) {
        String tile = object.getTileName();
        if (tile != null && !tile.isBlank()) {
            return tile.trim();
        }
        String named = object.getObjectName();
        return named == null || named.isBlank() ? object.getClass().getSimpleName() : named.trim();
    }
}
