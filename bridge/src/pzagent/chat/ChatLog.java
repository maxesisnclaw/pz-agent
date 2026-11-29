package pzagent.chat;

import pzagent.json.Json;
import zombie.chat.ChatBase;
import zombie.chat.ChatManager;
import zombie.chat.ChatMessage;

import java.lang.reflect.Field;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Comparator;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;

/**
 * Gives the game's chat buffers a monotonic sequence number. Messages are discovered by reading the
 * private ChatBase buffers (no byte-code hooks); every call must happen on the game main thread.
 */
public final class ChatLog {
    private static final int MAX_KEPT = 500;
    private static final String[] NAMED_CHATS = {
        "generalChat", "sayChat", "shoutChat", "factionChat", "safehouseChat", "radioChat", "adminChat", "serverChat"};

    private record Entry(long seq, ChatMessage message, String channel) { }

    private final IdentityHashMap<ChatMessage, Boolean> known = new IdentityHashMap<>();
    private final List<Entry> entries = new ArrayList<>();
    private long lastSeq;
    private Field mpChatsField;
    private Field messagesField;

    public long lastSeq() {
        return lastSeq;
    }

    public Map<String, Object> since(long afterSeq) throws ReflectiveOperationException {
        refresh();
        List<Map<String, Object>> messages = new ArrayList<>();
        for (Entry entry : entries) {
            if (entry.seq() > afterSeq) {
                messages.add(toJson(entry));
            }
        }
        return Json.obj("lastSeq", lastSeq, "count", messages.size(), "messages", messages);
    }

    @SuppressWarnings("unchecked")
    public void refresh() throws ReflectiveOperationException {
        ChatManager manager = ChatManager.getInstance();
        if (manager == null) {
            return;
        }
        List<Entry> fresh = new ArrayList<>();
        for (ChatBase chat : allChats(manager)) {
            Collection<Object> buffer = (Collection<Object>) messagesField().get(chat);
            for (Object raw : buffer.toArray()) {
                ChatMessage message = (ChatMessage) raw;
                if (known.putIfAbsent(message, Boolean.TRUE) == null) {
                    fresh.add(new Entry(0, message, channelName(chat)));
                }
            }
        }
        fresh.sort(Comparator.comparing((Entry e) -> e.message().getDatetime()));
        for (Entry entry : fresh) {
            entries.add(new Entry(++lastSeq, entry.message(), entry.channel()));
        }
        trim();
    }

    private void trim() {
        // `known` is deliberately not pruned: the game may keep the message, and forgetting it would re-number it.
        while (entries.size() > MAX_KEPT) {
            entries.remove(0);
        }
    }

    @SuppressWarnings("unchecked")
    private List<ChatBase> allChats(ChatManager manager) throws ReflectiveOperationException {
        IdentityHashMap<ChatBase, Boolean> chats = new IdentityHashMap<>();
        Map<Integer, ChatBase> mpChats = (Map<Integer, ChatBase>) mpChatsField().get(manager);
        for (Object chat : mpChats.values().toArray()) {
            chats.put((ChatBase) chat, Boolean.TRUE);
        }
        for (String fieldName : NAMED_CHATS) {
            Field field = ChatManager.class.getDeclaredField(fieldName);
            field.setAccessible(true);
            Object chat = field.get(manager);
            if (chat != null) {
                chats.put((ChatBase) chat, Boolean.TRUE);
            }
        }
        return new ArrayList<>(chats.keySet());
    }

    private Field mpChatsField() throws NoSuchFieldException {
        if (mpChatsField == null) {
            mpChatsField = ChatManager.class.getDeclaredField("mpChats");
            mpChatsField.setAccessible(true);
        }
        return mpChatsField;
    }

    private Field messagesField() throws NoSuchFieldException {
        if (messagesField == null) {
            messagesField = ChatBase.class.getDeclaredField("messages");
            messagesField.setAccessible(true);
        }
        return messagesField;
    }

    private static String channelName(ChatBase chat) {
        String name = chat.getType().name();
        return "general".equals(name) ? "all" : name;
    }

    private static Map<String, Object> toJson(Entry entry) {
        ChatMessage message = entry.message();
        return Json.obj(
                "seq", entry.seq(),
                "time", String.valueOf(message.getDatetime()),
                "channel", entry.channel(),
                "author", message.getAuthor(),
                "text", message.getText(),
                "serverAlert", message.isServerAlert());
    }
}
