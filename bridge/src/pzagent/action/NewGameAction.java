package pzagent.action;

import pzagent.game.GameThread;
import pzagent.game.Lua;
import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import se.krka.kahlua.vm.KahluaTable;
import se.krka.kahlua.vm.KahluaTableIterator;
import zombie.Lua.LuaManager;
import zombie.characters.SurvivorDesc;
import zombie.characters.SurvivorFactory;
import zombie.characters.professions.CharacterProfessionDefinition;
import zombie.core.GameMode;
import zombie.gameStates.LoadingQueueState;
import zombie.gameStates.MainScreenState;
import zombie.inventory.InventoryItem;
import zombie.inventory.InventoryItemFactory;
import zombie.iso.IsoWorld;
import zombie.scripting.objects.CharacterProfession;
import zombie.scripting.objects.ItemBodyLocation;
import zombie.scripting.objects.ResourceLocation;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ThreadLocalRandom;

/**
 * POST /debug/new_singleplayer: builds a brand-new single-player world from the main menu, the way the menu does it.
 *
 * <p>The vanilla path is NewGameScreen:clickPlay → MapSpawnSelect:clickNext → CharacterCreationMain "NEXT":
 * {@code getWorld():setGameMode(mode)}, {@code setSandboxPreset(getSandboxPreset(mode))}, {@code getWorld():setWorld(name)},
 * {@code MainScreen.instance.createWorld = true}, then {@code createWorld(world)} and
 * {@code forceChangeState(LoadingQueueState.new())}. This does the same calls in the same order with the character
 * creation collapsed to its defaults (SurvivorFactory.CreateSurvivor + the UNEMPLOYED profession, the same data
 * CharacterCreationProfession writes on "next").
 *
 * <p>The base game modes of this build are APOCALYPSE / OUTBREAK / EXTINCTION / RISING / SANDBOX / CHALLENGES
 * ({@code zombie.core.GameMode} static fields; NewGameScreen.defaultGameModeData lists exactly those). "Builder" and
 * "Survivor" are B41 preset names and do not exist here, so they are refused with that list instead of being mapped to
 * something else.
 */
public final class NewGameAction {
    private static final String DEFAULT_PRESET = "Apocalypse";

    private NewGameAction() { }

    public static Map<String, Object> run(Request request) {
        requireMainMenu();
        String saveName = request.requireString("saveName").trim();
        String sanitized = LuaManager.GlobalObject.sanitizeWorldName(saveName);
        if (!saveName.equals(sanitized)) {
            throw ApiException.badRequest("'saveName' is not a valid world name (the game would store it as '"
                    + sanitized + "')");
        }
        GameMode mode = gameMode(request.string("preset", DEFAULT_PRESET));
        String spawnRegion = request.string("spawnRegion", "").trim();
        String forename = request.string("forename", "").trim();
        String surname = request.string("surname", "").trim();
        if (!spawnRegion.isEmpty()) {
            validateSpawnRegion(spawnRegion);
        }

        KahluaTable mainScreen = mainScreen();
        IsoWorld world = LuaManager.GlobalObject.getWorld();
        world.setGameMode(mode);
        if (mode != GameMode.SANDBOX) {
            world.setPreset(mode.toString());
        }
        Lua.call("MainScreen", "setDefaultSandboxVars", mainScreen);
        Lua.call("MainScreen", "setSandboxPreset", mainScreen,
                Lua.call("SandboxOptionsScreen", "getSandboxPreset", mainScreen.rawget("sandOptions"),
                        mode == GameMode.SANDBOX ? GameMode.APOCALYPSE.toString() : mode.toString()));
        world.setMap("DEFAULT");
        world.setWorld(saveName);
        if (!spawnRegion.isEmpty()) {
            Lua.global("setSpawnRegion", spawnRegion);
        }
        mainScreen.rawset("createWorld", Boolean.TRUE);
        mainScreen.rawset("desc", survivor(forename, surname));

        GameThread.post(() -> generateWorld(saveName));
        return Json.obj("started", true, "saveName", saveName, "preset", mode.toString(),
                "spawnRegion", spawnRegion.isEmpty() ? null : spawnRegion,
                "note", "world generation runs on the game's main thread; poll /health until gameState is "
                        + "GameLoadingState, then POST /debug/click_to_start once loading is done");
    }

    /** The heavy half of CharacterCreationMain "NEXT": build the map, then hand over to the loading queue. */
    private static void generateWorld(String saveName) {
        try {
            LuaManager.GlobalObject.createWorld(saveName);
            LuaManager.GlobalObject.forceChangeState(new LoadingQueueState());
        } catch (Throwable t) {
            System.err.println("[pz-agent] new_singleplayer failed: " + t);
        }
    }

    private static SurvivorDesc survivor(String forename, String surname) {
        SurvivorDesc desc = SurvivorFactory.CreateSurvivor();
        if (!forename.isEmpty()) {
            desc.setForename(forename);
        }
        if (!surname.isEmpty()) {
            desc.setSurname(surname);
        }
        CharacterProfessionDefinition unemployed =
                CharacterProfessionDefinition.getCharacterProfessionDefinition(CharacterProfession.UNEMPLOYED);
        if (unemployed != null) {
            desc.setProfessionSkills(unemployed);
            desc.setCharacterProfession(unemployed.getType());
        }
        dressDefaultOutfit(desc);
        return desc;
    }

    /**
     * Mirrors {@code CharacterCreationMain:randomGenericOutfit()} for the default clothing pool so new characters
     * spawn in vanilla starter clothes and shoes rather than naked and barefoot.
     */
    private static void dressDefaultOutfit(SurvivorDesc desc) {
        KahluaTable definitions;
        try {
            definitions = Lua.table("ClothingSelectionDefinitions");
        } catch (Lua.LuaCallException e) {
            return;
        }
        Object defaultObj = definitions.rawget("default");
        if (!(defaultObj instanceof KahluaTable defaultTable)) {
            return;
        }
        Object genderObj = defaultTable.rawget(desc.isFemale() ? "Female" : "Male");
        if (!(genderObj instanceof KahluaTable genderTable)) {
            return;
        }
        if (desc.getWornItems() != null) {
            desc.getWornItems().clear();
        }
        ThreadLocalRandom rng = ThreadLocalRandom.current();
        KahluaTableIterator it = genderTable.iterator();
        while (it.advance()) {
            Object key = it.getKey();
            Object val = it.getValue();
            if (!(key instanceof String bodyLocation) || !(val instanceof KahluaTable spec)) {
                continue;
            }
            Object chanceObj = spec.rawget("chance");
            if (chanceObj instanceof Number chance) {
                double c = chance.doubleValue();
                if (c <= 0.0 || rng.nextInt(100) >= c) {
                    continue;
                }
            }
            Object itemsObj = spec.rawget("items");
            if (!(itemsObj instanceof KahluaTable itemsTable)) {
                continue;
            }
            List<String> candidates = new ArrayList<>();
            int len = itemsTable.len();
            for (int i = 1; i <= len; i++) {
                Object entry = itemsTable.rawget(i);
                if (entry instanceof String s && !s.isEmpty()) {
                    candidates.add(s);
                }
            }
            if (candidates.isEmpty()) {
                continue;
            }
            String chosen = candidates.get(rng.nextInt(candidates.size()));
            InventoryItem item = InventoryItemFactory.CreateItem(chosen);
            if (item == null) {
                continue;
            }
            ItemBodyLocation location = ItemBodyLocation.get(ResourceLocation.of(bodyLocation));
            if (location != null) {
                desc.setWornItem(location, item);
            }
        }
    }

    private static GameMode gameMode(String preset) {
        String wanted = preset.trim().toLowerCase(Locale.ROOT);
        GameMode mode = switch (wanted) {
            case "apocalypse" -> GameMode.APOCALYPSE;
            case "outbreak" -> GameMode.OUTBREAK;
            case "extinction" -> GameMode.EXTINCTION;
            case "rising" -> GameMode.RISING;
            case "sandbox" -> GameMode.SANDBOX;
            default -> null;
        };
        if (mode == null) {
            throw new ApiException(400, "unknown_preset", "no single-player mode named '" + preset
                    + "' in this build", Json.obj("available",
                    List.of("Apocalypse", "Outbreak", "Extinction", "Rising", "Sandbox")));
        }
        return mode;
    }

    /** The spawn regions the client knows (SpawnRegionMgr, the table MapSpawnSelect lists); absent = not validated. */
    private static void validateSpawnRegion(String wanted) {
        KahluaTable manager;
        try {
            manager = Lua.table("SpawnRegionMgr");
        } catch (Lua.LuaCallException e) {
            return;
        }
        Object regions = manager.rawget("getSpawnRegions");
        if (regions == null) {
            return;
        }
        Object result = Lua.call("SpawnRegionMgr", "getSpawnRegions");
        if (!(result instanceof List<?> list)) {
            return;
        }
        List<String> names = new ArrayList<>();
        for (Object entry : list) {
            Object name = entry instanceof KahluaTable table ? table.rawget("name") : null;
            if (name == null && entry != null) {
                name = readName(entry);
            }
            if (name != null) {
                names.add(String.valueOf(name));
            }
        }
        if (names.isEmpty()) {
            return;
        }
        for (String name : names) {
            if (name.equalsIgnoreCase(wanted)) {
                return;
            }
        }
        throw new ApiException(400, "unknown_spawn_region", "no spawn region named '" + wanted + "'", Json.obj("available", names));
    }

    private static Object readName(Object entry) {
        try {
            return entry.getClass().getField("name").get(entry);
        } catch (ReflectiveOperationException e) {
            return null;
        }
    }

    private static void requireMainMenu() {
        Object current = zombie.GameWindow.states == null ? null : zombie.GameWindow.states.current;
        if (!(current instanceof MainScreenState)) {
            throw ApiException.conflict("not_on_main_menu", "current state is "
                    + (current == null ? "none" : current.getClass().getSimpleName()));
        }
    }

    private static KahluaTable mainScreen() {
        Object instance = Lua.table("MainScreen").rawget("instance");
        if (!(instance instanceof KahluaTable table)) {
            throw ApiException.conflict("menu_not_ready", "Lua MainScreen.instance is not available yet");
        }
        return table;
    }
}
