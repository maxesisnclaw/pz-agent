package pzagent.perception;

import pzagent.action.ActionTracker;
import pzagent.action.TimedActions;
import pzagent.json.Json;
import pzagent.world.Round;
import pzagent.world.Squares;
import pzagent.world.WorldDoors;
import pzagent.world.Zombies;
import zombie.GameTime;
import zombie.characters.BodyDamage.BodyPart;
import zombie.characters.CharacterStat;
import zombie.characters.IsoPlayer;
import zombie.characters.Stats;
import zombie.inventory.InventoryItem;
import zombie.inventory.types.HandWeapon;
import zombie.inventory.types.InventoryContainer;
import zombie.iso.BuildingDef;
import zombie.iso.IsoGridSquare;
import zombie.iso.IsoWorld;
import zombie.iso.RoomDef;
import zombie.network.GameClient;
import zombie.scripting.objects.ItemBodyLocation;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

/** Builds the GET /state document (main thread only). */
public final class StateReport {
    private static final int NEAREST_ZOMBIE_LIMIT = 15;

    private StateReport() { }

    /** The class of the placement / build cursor the local player is dragging (the game's `getDrag`), or null. */
    private static Object placementCursor() {
        zombie.iso.IsoCell cell = zombie.iso.IsoCell.getInstance();
        se.krka.kahlua.vm.KahluaTable drag = cell == null ? null : cell.getDrag(0);
        return drag == null ? null : String.valueOf(drag.rawget("Type"));
    }

    public static Map<String, Object> build(IsoPlayer player, Map<String, Object> activeMove) {
        Map<String, Object> report = Json.obj(
                "name", player.getFullName(),
                "username", player.getUsername(),
                "onlineId", (int) player.getOnlineID());
        report.put("multiplayer", GameClient.client);
        report.put("playerDead", player.isDead());
        report.put("isAsleep", player.isAsleep());
        report.put("placementCursor", placementCursor());
        report.put("zombieKills", player.getZombieKills());
        report.put("equippedWeapon", equippedWeapon(player));
        report.put("meleeReach", Round.two(Zombies.meleeReach(player)));
        report.putAll(location(player));
        report.putAll(vitals(player));
        report.put("injuries", injuries(player));
        report.put("helicopter", helicopter(player));
        report.putAll(gameTime());
        report.putAll(threats(player));
        report.put("nearbyPlayers", nearbyPlayers(player));
        report.put("currentActions", TimedActions.describeQueue(player));
        // bridge 0.6.2: how the queued actions really ended (absent when the tracker is not in the game's Lua)
        Map<String, Object> tracked = ActionTracker.report();
        if (tracked != null) {
            report.putAll(tracked);
        }
        report.put("activeMove", activeMove);
        return report;
    }

    private static Map<String, Object> location(IsoPlayer player) {
        IsoGridSquare square = player.getCurrentSquare();
        boolean inBuilding = square != null && square.getBuilding() != null;
        // the map-stable definition id (long): IsoBuilding.getID() is a runtime handle that changes with every restart,
        // BuildingDef.getID() is the id the map itself persists — so it is sent as a decimal string and survives JSON
        // numbers being read back as doubles
        BuildingDef def = WorldDoors.defOf(square);
        return Json.obj(
                "x", Round.two(player.getX()),
                "y", Round.two(player.getY()),
                "z", Round.two(player.getZ()),
                "isOutside", player.isOutside(),
                "roomName", square != null && square.getRoom() != null ? square.getRoom().getName() : null,
                "buildingId", inBuilding ? square.getBuilding().getID() : null,
                "buildingDefId", def == null ? null : Long.toString(def.getID()),
                "buildingRooms", buildingRooms(def),
                "sitting", player.isSitOnGround(),
                "running", player.isRunning(),
                "sneaking", player.isSneaking(),
                "backBag", backBag(player));
    }

    /** Sorted, deduplicated room names of the current building, or an empty list when outside / unknown. */
    private static List<String> buildingRooms(BuildingDef def) {
        if (def == null || def.getRooms() == null) {
            return List.of();
        }
        Set<String> names = new TreeSet<>();
        for (RoomDef room : def.getRooms()) {
            if (room == null) {
                continue;
            }
            String name = room.getName();
            if (name != null && !name.isBlank()) {
                names.add(name);
            }
        }
        return List.copyOf(names);
    }

    /** The backpack worn on the back (the game's own worn-item slot), or null when nothing is worn there. */
    private static Map<String, Object> backBag(IsoPlayer player) {
        InventoryItem worn = player.getWornItem(ItemBodyLocation.BACK);
        if (!(worn instanceof InventoryContainer bag)) {
            return null;
        }
        return Json.obj(
                "name", bag.getName(),
                "fullType", bag.getFullType(),
                "capacity", bag.getCapacity(),
                "effectiveCapacity", bag.getEffectiveCapacity(player),
                "weightReduction", bag.getWeightReduction());
    }

    /** The weapon in the hands (primary hand first, then the secondary), or null when bare-handed. */
    private static Map<String, Object> equippedWeapon(IsoPlayer player) {
        InventoryItem held = player.getPrimaryHandItem();
        if (!(held instanceof HandWeapon)) {
            held = player.getSecondaryHandItem();
        }
        if (!(held instanceof HandWeapon weapon)) {
            return null;
        }
        return Json.obj(
                "id", weapon.getID(),
                "name", weapon.getName(),
                "fullType", weapon.getFullType(),
                "maxDamage", Round.two(weapon.getMaxDamage()),
                "maxRange", Round.two(weapon.getMaxRange()),
                "condition", weapon.getCondition(),
                "conditionMax", weapon.getConditionMax(),
                "twoHanded", weapon.isTwoHandWeapon(),
                "ranged", weapon.isRanged());
    }

    private static Map<String, Object> vitals(IsoPlayer player) {
        Stats stats = player.getStats();
        return Json.obj(
                "health", Round.two(player.getHealth()),
                "bodyHealth", Round.two(player.getBodyDamage().getOverallBodyHealth()),
                "hunger", Round.two(stats.get(CharacterStat.HUNGER)),
                "thirst", Round.two(stats.get(CharacterStat.THIRST)),
                "fatigue", Round.two(stats.get(CharacterStat.FATIGUE)),
                "endurance", Round.two(stats.get(CharacterStat.ENDURANCE)),
                "stress", Round.two(stats.get(CharacterStat.STRESS)),
                "pain", Round.two(stats.get(CharacterStat.PAIN)),
                "inventoryWeight", Round.two(player.getInventoryWeight()),
                "maxWeight", player.getMaxWeight(),
                // 0.7.4: the shoes' wear (null = nothing on the feet, 0 = worn through). Both are bare feet to the engine on
                // broken glass, so the runtime and the thinking layer can see it without opening the inventory.
                "shoesCondition", shoesCondition(player));
    }

    /** The condition of the worn shoes ({@code ItemBodyLocation.SHOES}), or null when nothing is worn there. */
    private static Integer shoesCondition(IsoPlayer player) {
        InventoryItem worn = player.getWornItems() == null ? null : player.getWornItems().getItem(ItemBodyLocation.SHOES);
        return worn == null ? null : worn.getCondition();
    }

    /** Only body parts with something wrong with them are listed. */
    public static List<Map<String, Object>> injuries(IsoPlayer player) {
        List<Map<String, Object>> injured = new ArrayList<>();
        for (BodyPart part : player.getBodyDamage().getBodyParts()) {
            if (hasCondition(part)) {
                injured.add(Json.obj(
                        "part", part.getType().name(),
                        "bleeding", part.bleeding(),
                        "scratched", part.scratched(),
                        "cut", part.isCut(),
                        "deepWounded", part.deepWounded(),
                        "bitten", part.bitten(),
                        "burnt", part.isBurnt(),
                        "infected", part.IsInfected(),
                        "stitched", part.stitched(),
                        "bandaged", part.bandaged(),
                        "bandageLife", Round.two(part.getBandageLife()),
                        // bridge 0.7.3: what a bandage alone does not show — a shard still in the part, a fracture, a
                        // splint, and a dressing that has gone dirty (its life ran out or it was soaked)
                        "haveGlass", part.haveGlass(),
                        "fractured", part.getFractureTime() > 0f,
                        "splint", part.isSplint(),
                        "bandageDirty", part.isBandageDirty(),
                        // 0.7.4: how far the wound still has to go. A deep wound keeps bleeding and a scratch keeps stinging
                        // long after the bandage says nothing: 0.7.3's healed test read a still-deep part as healed.
                        "bleedingTime", Round.two(part.getBleedingTime()),
                        "deepWoundTime", Round.two(part.getDeepWoundTime()),
                        "woundInfected", part.isInfectedWound(),
                        "pain", Round.two(part.getPain()),
                        "health", Round.two(part.getHealth())));
            }
        }
        return injured;
    }

    public static boolean hasCondition(BodyPart part) {
        // bridge 0.7.3: glass, a fracture or a splint outlives the dressing — a part whose bandage came off and whose
        // surface wounds healed would otherwise never be reported again, and the shard in it never treated
        return part.bleeding() || part.scratched() || part.isCut() || part.deepWounded() || part.bitten()
                || part.isBurnt() || part.bandaged() || part.IsInfected() || part.stitched()
                || part.haveGlass() || part.getFractureTime() > 0f || part.isSplint();
    }

    /**
     * bridge 0.7.5: the lone helicopter event. The chopper is only in the world while the event runs; when it hovers
     * over the character its presence is what draws a horde, so the runtime needs to see it before the zombies arrive.
     */
    private static Map<String, Object> helicopter(IsoPlayer player) {
        zombie.iso.Helicopter h = IsoWorld.instance == null ? null : IsoWorld.instance.helicopter;
        if (h == null || !h.isActive()) {
            return Json.obj("active", false);
        }
        return Json.obj(
                "active", true,
                "targetPlayer", h.target == player,
                "dist", Round.one(Math.hypot(h.x - player.getX(), h.y - player.getY())),
                "x", Round.one(h.x),
                "y", Round.one(h.y));
    }

    private static Map<String, Object> gameTime() {
        GameTime time = GameTime.getInstance();
        return Json.obj(
                "gameTime", String.format("%04d-%02d-%02d %02d:%02d", time.getYear(), time.getMonth() + 1,
                        time.getDayPlusOne(), time.getHour(), time.getMinutes()),
                "timeOfDay", Round.two(time.getTimeOfDay()),
                "day", time.getDayPlusOne(),
                "daysSurvived", time.getDaysSurvived(),
                // world clock, not the character's: the calendar day of the game date (7/9 = day 1, midnight makes it day 2)
                "gameDay", CalendarDay.of(time.getWorldAgeHours()));
    }

    private static Map<String, Object> threats(IsoPlayer player) {
        List<Zombies.Sighting> sightings = Zombies.byDistance(player);
        List<Map<String, Object>> nearest = new ArrayList<>();
        for (Zombies.Sighting sighting : sightings.subList(0, Math.min(NEAREST_ZOMBIE_LIMIT, sightings.size()))) {
            nearest.add(Json.obj(
                    "id", sighting.zombie().zombieId,
                    "distance", Round.two(sighting.distance()),
                    "x", Round.two(sighting.zombie().getX()),
                    "y", Round.two(sighting.zombie().getY()),
                    "floor", (int) Math.floor(sighting.zombie().getZ()),
                    "knockedDown", sighting.zombie().isKnockedDown(),
                    "targetsPlayer", sighting.zombie().getTarget() == player,
                    "sameBuilding", Zombies.sameBuilding(player, sighting.zombie()),
                    "sameRoom", Zombies.sameRoom(player, sighting.zombie()),
                    "visible", Zombies.visible(player, sighting.zombie()),
                    "meleeReachable", Zombies.meleeReachable(player, sighting.zombie())));
        }
        return Json.obj("zombieCount", sightings.size(), "nearestZombies", nearest);
    }

    private static List<Map<String, Object>> nearbyPlayers(IsoPlayer self) {
        List<Map<String, Object>> others = new ArrayList<>();
        for (IsoPlayer other : GameClient.IDToPlayerMap.values().toArray(new IsoPlayer[0])) {
            if (other != self && other != null) {
                others.add(Json.obj(
                        "username", other.getUsername(),
                        "name", other.getFullName(),
                        "x", Round.two(other.getX()),
                        "y", Round.two(other.getY()),
                        "z", Round.two(other.getZ()),
                        "distance", Round.two(Squares.distance(self, other.getX(), other.getY()))));
            }
        }
        return others;
    }
}
