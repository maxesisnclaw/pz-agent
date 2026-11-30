package pzagent.action;

import pzagent.game.Lua;
import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.json.Json;
import pzagent.world.Inventories;
import se.krka.kahlua.vm.KahluaTable;
import zombie.characters.IsoPlayer;
import zombie.entity.components.crafting.recipe.HandcraftLogic;
import zombie.inventory.ItemContainer;
import zombie.scripting.ScriptManager;
import zombie.scripting.entity.components.crafting.CraftRecipe;
import zombie.scripting.entity.components.crafting.InputScript;
import zombie.scripting.entity.components.crafting.OutputScript;
import zombie.scripting.objects.Item;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** B42 CraftRecipe system: which recipes the character can make right now, and starting one the way the handcraft window does. */
public final class CraftActions {
    private static final int DEFAULT_LIMIT = 40;
    private static final int MAX_LIMIT = 200;
    private static final int NAMES_PER_SLOT = 2;
    private static final double LOCAL_PLAYER = GenericInteract.LOCAL_PLAYER;

    private CraftActions() { }

    /** Main thread. Query: {@code scope=available|canPerform&limit=40}. */
    @SuppressWarnings("unchecked")
    public static Map<String, Object> recipes(IsoPlayer player, Request request) {
        long started = System.nanoTime();
        String scope = request.queryString("scope", "available");
        if (!"available".equals(scope) && !"canPerform".equals(scope)) {
            throw ApiException.badRequest("scope must be available or canPerform");
        }
        int limit = (int) Math.max(1, Math.min(MAX_LIMIT, request.queryDouble("limit", DEFAULT_LIMIT)));
        ArrayList<ItemContainer> containers = (ArrayList<ItemContainer>) Lua.call("ISInventoryPaneContextMenu", "getContainers", player);
        HandcraftLogic logic = new HandcraftLogic(player, null, null);
        logic.setContainers(containers);

        int total = 0;
        int valid = 0;
        int canPerformCount = 0;
        int availableCount = 0;
        List<Map<String, Object>> picked = new ArrayList<>();
        for (CraftRecipe recipe : ScriptManager.instance.getAllCraftRecipes()) {
            total++;
            try {
                if (!logic.isValidRecipeForCharacter(recipe)) {
                    continue;
                }
                valid++;
                boolean can = logic.canCharacterPerformRecipe(recipe);
                boolean available = can || logic.isRecipeAvailableForCharacter(recipe);
                canPerformCount += can ? 1 : 0;
                availableCount += available ? 1 : 0;
                if ("canPerform".equals(scope) ? can : available) {
                    picked.add(describe(player, recipe, can));
                }
            } catch (RuntimeException e) {
                // a recipe the engine cannot evaluate is simply not offered
            }
        }
        picked.sort(Comparator.comparing((Map<String, Object> m) -> !Boolean.TRUE.equals(m.get("canPerform")))
                .thenComparing(m -> String.valueOf(m.get("name"))));
        List<Map<String, Object>> shown = picked.size() > limit ? picked.subList(0, limit) : picked;
        return Json.obj("scope", scope, "total", total, "valid", valid, "canPerform", canPerformCount,
                "available", availableCount, "count", shown.size(), "truncated", picked.size() > shown.size(),
                "ms", Math.round((System.nanoTime() - started) / 10_000.0) / 100.0, "recipes", shown);
    }

    /** Main thread. Body: {@code {recipe, keyItemId?}}. */
    public static Map<String, Object> start(IsoPlayer player, Request request) {
        String recipe = request.requireString("recipe");
        Object key = null;
        if (request.has("keyItemId")) {
            int id = (int) request.requireNumber("keyItemId");
            Inventories.Located located = Inventories.find(player, id);
            key = located != null ? located.item() : (Object) Double.valueOf(id);
        }
        InteractLua.ensureLoaded();
        Object raw;
        try {
            raw = Lua.call("PZA", "craftStart", LOCAL_PLAYER, recipe, key);
        } catch (Lua.LuaCallException e) {
            throw new ApiException(500, "lua_error", e.getMessage());
        }
        if (!(raw instanceof KahluaTable table)) {
            throw new ApiException(500, "lua_error", "PZA.craftStart returned nothing");
        }
        if (!Boolean.TRUE.equals(table.rawget("ok"))) {
            String code = String.valueOf(table.rawget("err"));
            int status = "recipe_not_found".equals(code) ? 404 : 409;
            throw new ApiException(status, code, "craft refused: " + code,
                    Json.obj("recipe", recipe, "keyItem", table.rawget("keyItem")));
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("recipe", table.rawget("recipe"));
        result.put("accepted", Boolean.TRUE.equals(table.rawget("accepted")));
        result.put("queue", GenericInteract.plainList(table.rawget("queue")));
        result.put("keyItem", table.rawget("keyItem"));
        return result;
    }

    private static Map<String, Object> describe(IsoPlayer player, CraftRecipe recipe, boolean canPerform) {
        List<String> inputs = new ArrayList<>();
        for (InputScript input : recipe.getInputs()) {
            inputs.add(inputText(input));
        }
        List<String> outputs = new ArrayList<>();
        for (OutputScript output : recipe.getOutputs()) {
            outputs.add(outputText(output));
        }
        return Json.obj("name", recipe.getName(), "displayName", recipe.getTranslationName(),
                "category", recipe.getCategory(), "timeTicks", recipe.getTime(player), "canPerform", canPerform,
                "inputsSummary", String.join(", ", inputs), "outputsSummary", String.join(", ", outputs));
    }

    private static String inputText(InputScript input) {
        String names;
        List<Item> items = input.getPossibleInputItems();
        if (items == null || items.isEmpty()) {
            names = String.valueOf(input.getResourceType()).toLowerCase();
        } else {
            List<String> shown = new ArrayList<>();
            for (int i = 0; i < Math.min(NAMES_PER_SLOT, items.size()); i++) {
                shown.add(items.get(i).getDisplayName());
            }
            names = String.join("/", shown) + (items.size() > NAMES_PER_SLOT ? "/..." : "");
        }
        String amount = input.getIntAmount() > 1 ? " x" + input.getIntAmount() : "";
        return names + amount + (input.isTool() || input.isKeep() ? " [tool]" : "");
    }

    private static String outputText(OutputScript output) {
        List<Item> items = output.getPossibleResultItems();
        String name = items == null || items.isEmpty() ? String.valueOf(output.getResourceType()).toLowerCase() : items.get(0).getDisplayName();
        return name + (output.getIntAmount() > 1 ? " x" + output.getIntAmount() : "");
    }
}
