package pzagent.action;

import pzagent.http.ApiException;
import pzagent.json.Json;
import pzagent.http.Request;
import se.krka.kahlua.vm.KahluaTable;
import zombie.GameWindow;
import zombie.Lua.LuaManager;
import zombie.gameStates.TermsOfServiceState;
import zombie.network.Account;
import zombie.network.Server;

import java.util.Map;
import java.util.regex.Pattern;

/** Development-only helpers; not part of the stable agent contract. */
public final class DevControls {
    /** A bcrypt string as the vanilla client stores it: {@code $2a$12$} + 22 salt chars + 31 hash chars = 60 chars. */
    private static final Pattern BCRYPT = Pattern.compile("^\\$2[abxy]\\$\\d\\d\\$[./A-Za-z0-9]{53}$");

    private DevControls() { }

    /** Leaves the first-run Terms of Service screen the way its own "exit" callback does, without recording acceptance. */
    public static Map<String, Object> skipTermsOfService() {
        Object current = GameWindow.states == null ? null : GameWindow.states.current;
        if (!(current instanceof TermsOfServiceState state)) {
            throw ApiException.conflict("not_on_tos_screen", "current state is "
                    + (current == null ? "none" : current.getClass().getSimpleName()));
        }
        state.fromLua0("exit");
        return Json.obj("skipped", true, "acceptanceRecorded", false);
    }

    /**
     * Starts the multiplayer join exactly like the vanilla client does ({@code ConnectToServer.instance:connect(...)}),
     * for runs where nobody can click through the menu (locked workstation). Credentials arrive only in the request
     * body and are never logged or echoed. The character-creation screen (no living character on the account) is not
     * scripted.
     *
     * <p>Three ways to authenticate, all ending in the same Lua call; they differ in the {@code doHash} argument:
     * <ul>
     *   <li>{@code password}: plain text typed into the "Connect to server" popup, {@code doHash=true} (the client
     *       bcrypts it). If the text is already a bcrypt string it is sent as is ({@code doHash=false}) instead of
     *       being encrypted a second time.</li>
     *   <li>{@code passwordHash}: a bcrypt string such as the one in the saved account list, {@code doHash=false}.</li>
     *   <li>{@code useSavedAccount=true} (or neither password field given): the account saved in the client's own
     *       server list for {@code host}/{@code username}; its stored (already bcrypted) password, server password and
     *       auth type are used, exactly as the Connect button of the saved-account screen does. Nothing is written back
     *       to the saved list.</li>
     * </ul>
     */
    public static Map<String, Object> connect(Request request) {
        Object current = GameWindow.states == null ? null : GameWindow.states.current;
        if (current == null || !"MainScreenState".equals(current.getClass().getSimpleName())) {
            throw ApiException.conflict("not_on_main_menu", "current state is "
                    + (current == null ? "none" : current.getClass().getSimpleName()));
        }
        String host = request.requireString("host");
        String username = request.requireString("username");
        boolean hasPassword = request.has("password");
        boolean hasHash = request.has("passwordHash");
        boolean saved = request.flag("useSavedAccount", !hasPassword && !hasHash);

        String port = String.valueOf((long) request.number("port", 16261));
        String serverName = "";
        String password;
        String serverPassword = request.string("serverPassword", "");
        boolean doHash;
        double authType = request.number("authType", 1);
        String mode;
        if (saved) {
            Object[] found = savedAccount(host, request.has("port") ? (int) request.number("port", 0) : -1, username);
            Server server = (Server) found[0];
            Account account = (Account) found[1];
            password = account.getPwd();
            if (password == null || password.isEmpty()) {
                throw ApiException.conflict("saved_password_not_stored", "the saved account has no stored password; pass password or passwordHash");
            }
            username = account.getUserName();
            serverName = server.getName() == null ? "" : server.getName();
            port = String.valueOf(server.getPort());
            if (!request.has("serverPassword")) {
                serverPassword = server.getServerPassword() == null ? "" : server.getServerPassword();
            }
            authType = request.has("authType") ? authType : account.getAuthType();
            doHash = false;
            mode = "saved_account";
        } else if (hasHash) {
            password = request.requireString("passwordHash");
            doHash = false;
            mode = "password_hash";
        } else {
            password = request.requireString("password");
            doHash = !BCRYPT.matcher(password).matches();
            mode = doHash ? "plain_password" : "password_hash";
        }

        KahluaTable mainScreen = instanceOf("MainScreen");
        KahluaTable connectScreen = instanceOf("ConnectToServer");
        Object previous = mainScreen.rawget("bottomPanel");
        Object function = connectScreen.rawget("connect");
        if (previous == null || function == null) {
            throw ApiException.conflict("menu_not_ready", "MainScreen.bottomPanel / ConnectToServer:connect missing");
        }
        Object[] result = LuaManager.thread.pcall(function, new Object[] {
                connectScreen, previous, serverName, username, password, host, "", port, serverPassword,
                Boolean.FALSE, Boolean.valueOf(doHash), Double.valueOf(authType)});
        if (result == null || result.length == 0 || !Boolean.TRUE.equals(result[0])) {
            throw ApiException.conflict("connect_failed", "ConnectToServer:connect failed: "
                    + (result != null && result.length > 1 ? String.valueOf(result[1]) : "no result"));
        }
        return Json.obj("started", true, "host", host, "port", port, "username", username, "mode", mode, "hashed", !doHash);
    }

    /** Finds {@code [Server, Account]} in the client's saved server list (the same list the vanilla server screen shows). */
    private static Object[] savedAccount(String host, int port, String username) {
        Object function = LuaManager.env.rawget("getServerList");
        if (function == null) {
            throw ApiException.conflict("menu_not_ready", "Lua getServerList is not available yet");
        }
        Object[] result = LuaManager.thread.pcall(function, new Object[0]);
        if (result == null || result.length < 2 || !(result[1] instanceof KahluaTable servers)) {
            throw ApiException.conflict("menu_not_ready", "getServerList returned no table");
        }
        for (int i = 1; i <= servers.len(); i++) {
            if (!(servers.rawget(Double.valueOf(i)) instanceof Server server)) {
                continue;
            }
            boolean sameHost = host.equalsIgnoreCase(server.getIp()) || host.equalsIgnoreCase(server.getIp2());
            if (!sameHost || (port >= 0 && port != server.getPort())) {
                continue;
            }
            for (Account account : server.getAccounts()) {
                if (username.equalsIgnoreCase(account.getUserName())) {
                    return new Object[] {server, account};
                }
            }
        }
        throw ApiException.conflict("saved_account_not_found", "no saved account '" + username + "' for " + host
                + " in the client's server list");
    }

    private static KahluaTable instanceOf(String globalName) {
        Object global = LuaManager.env.rawget(globalName);
        Object instance = global instanceof KahluaTable table ? table.rawget("instance") : null;
        if (!(instance instanceof KahluaTable result)) {
            throw ApiException.conflict("menu_not_ready", "Lua " + globalName + ".instance is not available yet");
        }
        return result;
    }
}
