package pzagent.http;

import java.util.Map;

/** Parsed query string and JSON body with typed accessors that report bad input as HTTP 400. */
public final class Request {
    private final Map<String, String> query;
    private final Map<String, Object> body;

    public Request(Map<String, String> query, Map<String, Object> body) {
        this.query = query;
        this.body = body;
    }

    public String queryString(String key, String fallback) {
        return query.getOrDefault(key, fallback);
    }

    public double queryDouble(String key, double fallback) {
        String raw = query.get(key);
        if (raw == null) {
            return fallback;
        }
        try {
            return Double.parseDouble(raw);
        } catch (NumberFormatException e) {
            throw ApiException.badRequest("query parameter '" + key + "' is not a number");
        }
    }

    public long queryLong(String key, long fallback) {
        return (long) queryDouble(key, fallback);
    }

    /** Query flag: absent = fallback; "true"/"1" = true; "false"/"0" = false; anything else is a 400. */
    public boolean queryFlag(String key, boolean fallback) {
        String raw = query.get(key);
        if (raw == null || raw.isEmpty()) {
            return raw == null ? fallback : true;
        }
        return switch (raw.toLowerCase()) {
            case "true", "1", "yes" -> true;
            case "false", "0", "no" -> false;
            default -> throw ApiException.badRequest("query parameter '" + key + "' must be true or false");
        };
    }

    public boolean has(String key) {
        return body.containsKey(key) && body.get(key) != null;
    }

    public String string(String key, String fallback) {
        Object value = body.get(key);
        return value == null ? fallback : String.valueOf(value);
    }

    public String requireString(String key) {
        Object value = body.get(key);
        if (!(value instanceof String text) || text.isBlank()) {
            throw ApiException.badRequest("'" + key + "' must be a non-empty string");
        }
        return text;
    }

    public double number(String key, double fallback) {
        return has(key) ? requireNumber(key) : fallback;
    }

    public double requireNumber(String key) {
        Object value = body.get(key);
        if (value instanceof Number number) {
            return number.doubleValue();
        }
        if (value instanceof String text) {
            try {
                return Double.parseDouble(text.trim());
            } catch (NumberFormatException ignored) {
                // falls through to the shared error below
            }
        }
        throw ApiException.badRequest("'" + key + "' must be a number");
    }

    public boolean flag(String key, boolean fallback) {
        Object value = body.get(key);
        if (value == null) {
            return fallback;
        }
        if (value instanceof Boolean flag) {
            return flag;
        }
        throw ApiException.badRequest("'" + key + "' must be true or false");
    }
}
