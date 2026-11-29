package pzagent.action;

import pzagent.game.Lua;
import pzagent.http.ApiException;
import pzagent.http.Request;
import pzagent.world.Inventories;
import se.krka.kahlua.vm.KahluaTable;
import zombie.characters.IsoPlayer;
import zombie.inventory.types.Literature;
import zombie.scripting.objects.ItemTag;

import java.util.Map;

/** read_book: queues ISReadABook for a carried book or magazine. */
public final class ReadBookAction {
    private ReadBookAction() { }

    public static Map<String, Object> run(IsoPlayer player, Request request) {
        int itemId = (int) request.requireNumber("itemId");
        Inventories.Located located = Inventories.find(player, itemId);
        if (located == null) {
            throw ApiException.notFound("item_not_found", "item " + itemId + " is not carried");
        }
        if (!(located.item() instanceof Literature book)) {
            throw ApiException.conflict("not_readable", located.item().getName() + " is not a book or magazine");
        }
        if (book.hasTag(ItemTag.UNINTERESTING)) {
            throw ApiException.conflict("not_readable", book.getName() + " has nothing to read");
        }
        if (player.tooDarkToRead()) {
            throw ApiException.conflict("too_dark", "too dark to read here");
        }
        if (!Inventories.MAIN.equals(located.containerKey())) {
            Lua.call("ISInventoryPaneContextMenu", "transferIfNeeded", player, book);
        }
        KahluaTable action = TimedActions.newAction("ISReadABook", player, book);
        return ConsumeActions.queuedResult("ISReadABook", book, TimedActions.enqueue(action));
    }
}
