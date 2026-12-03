package pzagent.http;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import pzagent.json.Json;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.Executors;

/** Loopback-only JSON-over-HTTP front door; routes are registered as "METHOD /path". */
public final class BridgeServer {
    public interface Handler {
        Object handle(Request request) throws Exception;
    }

    private final Map<String, Handler> routes = new HashMap<>();
    private final HttpServer server;

    public BridgeServer(int port) throws IOException {
        server = HttpServer.create(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 32);
        server.setExecutor(Executors.newFixedThreadPool(8, runnable -> {
            Thread thread = new Thread(runnable, "pz-agent-http");
            thread.setDaemon(true);
            return thread;
        }));
        server.createContext("/", this::dispatch);
    }

    public void get(String path, Handler handler) {
        routes.put("GET " + path, handler);
    }

    public void post(String path, Handler handler) {
        routes.put("POST " + path, handler);
    }

    public void start() {
        server.start();
    }

    private void dispatch(HttpExchange exchange) throws IOException {
        int status = 200;
        Object body;
        try {
            Handler handler = routes.get(exchange.getRequestMethod() + " " + exchange.getRequestURI().getPath());
            if (handler == null) {
                throw new ApiException(404, "no_such_endpoint",
                        exchange.getRequestMethod() + " " + exchange.getRequestURI().getPath());
            }
            body = withOk(handler.handle(readRequest(exchange)));
        } catch (ApiException e) {
            status = e.status();
            body = e.toBody();
        } catch (IllegalArgumentException e) {
            status = 400;
            body = Json.obj("ok", false, "error", "bad_request", "message", String.valueOf(e.getMessage()));
        } catch (Throwable t) {
            status = 500;
            body = Json.obj("ok", false, "error", "internal", "message", t.toString());
        }
        reply(exchange, status, Json.stringify(body));
    }

    @SuppressWarnings("unchecked")
    private static Object withOk(Object result) {
        if (result instanceof Map<?, ?> map && !map.containsKey("ok")) {
            Map<String, Object> wrapped = new LinkedHashMap<>();
            wrapped.put("ok", true);
            wrapped.putAll((Map<String, Object>) map);
            return wrapped;
        }
        return result;
    }

    @SuppressWarnings("unchecked")
    private static Request readRequest(HttpExchange exchange) throws IOException {
        Map<String, String> query = parseQuery(exchange.getRequestURI().getRawQuery());
        String raw = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
        Map<String, Object> body = Map.of();
        if (!raw.isBlank()) {
            Object parsed = Json.parse(raw);
            if (!(parsed instanceof Map)) {
                throw ApiException.badRequest("request body must be a JSON object");
            }
            body = (Map<String, Object>) parsed;
        }
        return new Request(query, body);
    }

    private static Map<String, String> parseQuery(String rawQuery) {
        Map<String, String> query = new HashMap<>();
        if (rawQuery == null) {
            return query;
        }
        for (String pair : rawQuery.split("&")) {
            int eq = pair.indexOf('=');
            String key = eq < 0 ? pair : pair.substring(0, eq);
            String value = eq < 0 ? "" : pair.substring(eq + 1);
            query.put(URLDecoder.decode(key, StandardCharsets.UTF_8), URLDecoder.decode(value, StandardCharsets.UTF_8));
        }
        return query;
    }

    private static void reply(HttpExchange exchange, int status, String json) throws IOException {
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        exchange.sendResponseHeaders(status, bytes.length);
        try (OutputStream out = exchange.getResponseBody()) {
            out.write(bytes);
        }
    }
}
