package pzagent.http;

import pzagent.json.Json;

import java.util.Map;

/** A failure the HTTP client should see as a structured {"ok":false,"error":code} reply. */
public final class ApiException extends RuntimeException {
    private static final long serialVersionUID = 1L;
    private final int status;
    private final String code;
    private final transient Map<String, Object> detail;

    public ApiException(int status, String code, String message) {
        this(status, code, message, Map.of());
    }

    public ApiException(int status, String code, String message, Map<String, Object> detail) {
        super(message);
        this.status = status;
        this.code = code;
        this.detail = detail;
    }

    public static ApiException badRequest(String message) {
        return new ApiException(400, "bad_request", message);
    }

    public static ApiException notFound(String code, String message) {
        return new ApiException(404, code, message);
    }

    public static ApiException conflict(String code, String message) {
        return new ApiException(409, code, message);
    }

    public int status() {
        return status;
    }

    public Map<String, Object> toBody() {
        Map<String, Object> body = Json.obj("ok", false, "error", code, "message", getMessage());
        body.putAll(detail);
        return body;
    }
}
