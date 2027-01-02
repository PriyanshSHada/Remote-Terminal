package com.example.remoteterminal;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

@CapacitorPlugin(name = "AiProvider")
public class AiProviderPlugin extends Plugin {
    private static final String KEY_ALIAS = "remote-terminal-ai-api-key";
    private static final String SESSION_KEY_ALIAS = "remote-terminal-session-credentials";
    private static final String PREFS_NAME = "remote-terminal-ai";
    private static final String KEY_CIPHERTEXT = "api-key-ciphertext";
    private static final String KEY_IV = "api-key-iv";
    private static final String SESSION_PAIRING_PREFIX = "session-pairing-token-";
    private static final int MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
    private static final ExecutorService EXECUTOR = Executors.newCachedThreadPool();

    @PluginMethod
    public void storeApiKey(PluginCall call) {
        String apiKey = call.getString("apiKey");
        if (apiKey == null || apiKey.trim().isEmpty() || apiKey.length() > 4096) {
            call.reject("Enter an API key no longer than 4096 characters.");
            return;
        }
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey());
            byte[] encrypted = cipher.doFinal(apiKey.trim().getBytes(StandardCharsets.UTF_8));
            SharedPreferences.Editor editor = preferences().edit();
            editor.putString(KEY_CIPHERTEXT, Base64.encodeToString(encrypted, Base64.NO_WRAP));
            editor.putString(KEY_IV, Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP));
            if (!editor.commit()) throw new IllegalStateException("Could not save encrypted API key.");
            call.resolve();
        } catch (Exception error) {
            call.reject("Unable to securely store the API key: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void hasApiKey(PluginCall call) {
        String ciphertext = preferences().getString(KEY_CIPHERTEXT, null);
        JSObject result = new JSObject();
        result.put("configured", ciphertext != null && !ciphertext.isEmpty());
        call.resolve(result);
    }

    @PluginMethod
    public void clearApiKey(PluginCall call) {
        if (!preferences().edit().remove(KEY_CIPHERTEXT).remove(KEY_IV).commit()) {
            call.reject("Could not remove the saved API key.");
            return;
        }
        call.resolve();
    }

    @PluginMethod
    public void storeSessionPairingToken(PluginCall call) {
        String sessionId = call.getString("sessionId");
        String pairingToken = call.getString("pairingToken");
        if (sessionId == null || sessionId.trim().isEmpty() || sessionId.length() > 256 ||
            pairingToken == null || pairingToken.trim().isEmpty() || pairingToken.length() > 4096) {
            call.reject("A valid session ID and pairing token are required.");
            return;
        }
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey(SESSION_KEY_ALIAS));
            byte[] encrypted = cipher.doFinal(pairingToken.getBytes(StandardCharsets.UTF_8));
            String key = sessionPairingKey(sessionId);
            SharedPreferences.Editor editor = preferences().edit();
            editor.putString(key + "-ciphertext", Base64.encodeToString(encrypted, Base64.NO_WRAP));
            editor.putString(key + "-iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP));
            if (!editor.commit()) throw new IllegalStateException("Could not save the desktop pairing credential.");
            call.resolve();
        } catch (Exception error) {
            call.reject("Unable to securely store the desktop pairing credential: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void getSessionPairingToken(PluginCall call) {
        String sessionId = call.getString("sessionId");
        if (sessionId == null || sessionId.trim().isEmpty() || sessionId.length() > 256) {
            call.reject("A valid session ID is required.");
            return;
        }
        try {
            String key = sessionPairingKey(sessionId);
            String encryptedValue = preferences().getString(key + "-ciphertext", null);
            if (encryptedValue == null) {
                call.resolve(new JSObject());
                return;
            }
            String ivValue = preferences().getString(key + "-iv", null);
            if (ivValue == null) throw new IllegalStateException("Saved desktop pairing credential is incomplete.");
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(
                Cipher.DECRYPT_MODE,
                getOrCreateKey(SESSION_KEY_ALIAS),
                new GCMParameterSpec(128, Base64.decode(ivValue, Base64.NO_WRAP))
            );
            byte[] plaintext = cipher.doFinal(Base64.decode(encryptedValue, Base64.NO_WRAP));
            JSObject result = new JSObject();
            result.put("pairingToken", new String(plaintext, StandardCharsets.UTF_8));
            call.resolve(result);
        } catch (Exception error) {
            call.reject("Unable to read the saved desktop pairing credential: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void clearSessionPairingToken(PluginCall call) {
        String sessionId = call.getString("sessionId");
        if (sessionId == null || sessionId.trim().isEmpty() || sessionId.length() > 256) {
            call.reject("A valid session ID is required.");
            return;
        }
        try {
            String key = sessionPairingKey(sessionId);
            if (!preferences().edit().remove(key + "-ciphertext").remove(key + "-iv").commit()) {
                throw new IllegalStateException("Could not remove the saved desktop pairing credential.");
            }
            call.resolve();
        } catch (Exception error) {
            call.reject("Unable to remove the saved desktop pairing credential: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void completeChat(PluginCall call) {
        String baseUrl = call.getString("baseUrl");
        String model = call.getString("model");
        String protocol = call.getString("protocol");
        JSArray messages = call.getArray("messages");
        JSArray tools = call.getArray("tools");
        if (protocol != null && !protocol.equals("openai") && !protocol.equals("anthropic")) {
            call.reject("Choose OpenAI-compatible or Anthropic Messages API format.");
            return;
        }
        boolean useAnthropic = "anthropic".equals(protocol);
        if (model == null || model.trim().isEmpty() || model.length() > 200) {
            call.reject("A model name is required.");
            return;
        }
        if (messages == null || messages.length() == 0) {
            call.reject("At least one chat message is required.");
            return;
        }

        final URL endpoint;
        final String apiKey;
        try {
            endpoint = endpointFor(baseUrl, useAnthropic);
            apiKey = readApiKey();
        } catch (Exception error) {
            call.reject(error.getMessage(), error);
            return;
        }

        EXECUTOR.execute(() -> {
            HttpURLConnection connection = null;
            try {
                JSONObject payload = useAnthropic
                    ? buildAnthropicPayload(model, messages, tools)
                    : buildOpenAiPayload(model, messages, tools);

                connection = (HttpURLConnection) endpoint.openConnection();
                connection.setRequestMethod("POST");
                connection.setConnectTimeout(15_000);
                connection.setReadTimeout(90_000);
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json");
                if (useAnthropic) {
                    connection.setRequestProperty("x-api-key", apiKey);
                    connection.setRequestProperty("anthropic-version", "2023-06-01");
                } else {
                    connection.setRequestProperty("Authorization", "Bearer " + apiKey);
                }
                byte[] requestBody = payload.toString().getBytes(StandardCharsets.UTF_8);
                connection.setFixedLengthStreamingMode(requestBody.length);
                try (OutputStream output = connection.getOutputStream()) {
                    output.write(requestBody);
                }

                int status = connection.getResponseCode();
                InputStream stream = status >= 200 && status < 300
                    ? connection.getInputStream()
                    : connection.getErrorStream();
                byte[] responseBytes = readLimited(stream, MAX_RESPONSE_BYTES);
                String responseText = new String(responseBytes, StandardCharsets.UTF_8);
                if (status < 200 || status >= 300) {
                    String details = responseText.length() > 1200
                        ? responseText.substring(0, 1200)
                        : responseText;
                    throw new IllegalStateException("AI API returned HTTP " + status + ": " + details);
                }
                JSONObject response = new JSONObject(responseText);
                call.resolve(new JSObject(useAnthropic
                    ? normalizeAnthropicResponse(response).toString()
                    : responseText));
            } catch (Exception error) {
                call.reject("AI API request failed: " + error.getMessage(), error);
            } finally {
                if (connection != null) connection.disconnect();
            }
        });
    }

    private SharedPreferences preferences() {
        return getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    private SecretKey getOrCreateKey() throws Exception {
        return getOrCreateKey(KEY_ALIAS);
    }

    private SecretKey getOrCreateKey(String alias) throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        if (keyStore.containsAlias(alias)) {
            return (SecretKey) keyStore.getKey(alias, null);
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(
            alias,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true)
            .build());
        return generator.generateKey();
    }

    private String sessionPairingKey(String sessionId) {
        return SESSION_PAIRING_PREFIX + Base64.encodeToString(
            sessionId.getBytes(StandardCharsets.UTF_8),
            Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING
        );
    }

    private String readApiKey() throws Exception {
        String encryptedValue = preferences().getString(KEY_CIPHERTEXT, null);
        String ivValue = preferences().getString(KEY_IV, null);
        if (encryptedValue == null || ivValue == null) {
            throw new IllegalStateException("Save an API key in Settings before starting the AI agent.");
        }
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(
            Cipher.DECRYPT_MODE,
            getOrCreateKey(),
            new GCMParameterSpec(128, Base64.decode(ivValue, Base64.NO_WRAP))
        );
        byte[] plaintext = cipher.doFinal(Base64.decode(encryptedValue, Base64.NO_WRAP));
        return new String(plaintext, StandardCharsets.UTF_8);
    }

    private JSONObject buildOpenAiPayload(String model, JSArray messages, JSArray tools) throws Exception {
        JSONObject payload = new JSONObject();
        payload.put("model", model.trim());
        payload.put("messages", messages);
        payload.put("max_tokens", 2048);
        if (tools != null && tools.length() > 0) {
            payload.put("tools", tools);
            payload.put("tool_choice", "auto");
        }
        return payload;
    }

    private JSONObject buildAnthropicPayload(String model, JSArray messages, JSArray tools) throws Exception {
        JSONObject payload = new JSONObject();
        payload.put("model", model.trim());
        payload.put("max_tokens", 2048);
        JSONArray anthropicMessages = new JSONArray();
        StringBuilder systemPrompt = new StringBuilder();

        for (int i = 0; i < messages.length(); i++) {
            JSONObject message = messages.getJSONObject(i);
            String role = message.optString("role", "");
            Object content = message.opt("content");
            String text = content == null || content == JSONObject.NULL ? "" : content.toString();

            if (role.equals("system")) {
                if (!text.isEmpty()) {
                    if (systemPrompt.length() > 0) systemPrompt.append("\n\n");
                    systemPrompt.append(text);
                }
            } else if (role.equals("tool")) {
                JSONObject result = new JSONObject()
                    .put("type", "tool_result")
                    .put("tool_use_id", message.optString("tool_call_id", ""))
                    .put("content", text);
                appendAnthropicMessage(anthropicMessages, "user", new JSONArray().put(result));
            } else if (role.equals("assistant")) {
                JSONArray blocks = new JSONArray();
                if (!text.isEmpty()) blocks.put(new JSONObject().put("type", "text").put("text", text));
                JSONArray toolCalls = message.optJSONArray("tool_calls");
                if (toolCalls != null) {
                    for (int callIndex = 0; callIndex < toolCalls.length(); callIndex++) {
                        JSONObject toolCall = toolCalls.getJSONObject(callIndex);
                        JSONObject function = toolCall.getJSONObject("function");
                        JSONObject input = new JSONObject(function.optString("arguments", "{}"));
                        blocks.put(new JSONObject()
                            .put("type", "tool_use")
                            .put("id", toolCall.optString("id"))
                            .put("name", function.optString("name"))
                            .put("input", input));
                    }
                }
                appendAnthropicMessage(anthropicMessages, "assistant", blocks);
            } else if (role.equals("user")) {
                if (content instanceof JSONArray) {
                    JSONArray blocks = new JSONArray();
                    JSONArray sourceBlocks = (JSONArray) content;
                    for (int blockIndex = 0; blockIndex < sourceBlocks.length(); blockIndex++) {
                        JSONObject block = sourceBlocks.getJSONObject(blockIndex);
                        if (block.optString("type").equals("text")) blocks.put(new JSONObject().put("type", "text").put("text", block.optString("text")));
                        else if (block.optString("type").equals("image_url")) {
                            String url = block.getJSONObject("image_url").getString("url");
                            String prefix = "data:image/jpeg;base64,";
                            if (!url.startsWith(prefix)) throw new IllegalArgumentException("Unsupported screen image format.");
                            blocks.put(new JSONObject().put("type", "image").put("source", new JSONObject().put("type", "base64").put("media_type", "image/jpeg").put("data", url.substring(prefix.length()))));
                        } else throw new IllegalArgumentException("Unsupported image content block.");
                    }
                    appendAnthropicMessage(anthropicMessages, "user", blocks);
                } else appendAnthropicMessage(anthropicMessages, "user", text);
            } else {
                throw new IllegalArgumentException("Unsupported chat message role for Anthropic Messages: " + role);
            }
        }

        if (systemPrompt.length() > 0) payload.put("system", systemPrompt.toString());
        payload.put("messages", anthropicMessages);
        if (tools != null && tools.length() > 0) {
            JSONArray anthropicTools = new JSONArray();
            for (int i = 0; i < tools.length(); i++) {
                JSONObject function = tools.getJSONObject(i).getJSONObject("function");
                anthropicTools.put(new JSONObject()
                    .put("name", function.getString("name"))
                    .put("description", function.optString("description", ""))
                    .put("input_schema", function.getJSONObject("parameters")));
            }
            payload.put("tools", anthropicTools);
            payload.put("tool_choice", new JSONObject().put("type", "auto"));
        }
        return payload;
    }

    private void appendAnthropicMessage(JSONArray messages, String role, Object content) throws Exception {
        JSONObject last = messages.length() > 0 ? messages.getJSONObject(messages.length() - 1) : null;
        if (last == null || !last.optString("role").equals(role)) {
            messages.put(new JSONObject().put("role", role).put("content", content));
            return;
        }

        JSONArray combined = toAnthropicContentBlocks(last.opt("content"));
        JSONArray appended = toAnthropicContentBlocks(content);
        for (int i = 0; i < appended.length(); i++) combined.put(appended.get(i));
        last.put("content", combined);
    }

    private JSONArray toAnthropicContentBlocks(Object content) throws Exception {
        if (content instanceof JSONArray) return (JSONArray) content;
        JSONArray blocks = new JSONArray();
        if (content != null && content != JSONObject.NULL && !content.toString().isEmpty()) {
            blocks.put(new JSONObject().put("type", "text").put("text", content.toString()));
        }
        return blocks;
    }

    private JSONObject normalizeAnthropicResponse(JSONObject response) throws Exception {
        JSONArray content = response.optJSONArray("content");
        JSONArray toolCalls = new JSONArray();
        StringBuilder text = new StringBuilder();
        if (content != null) {
            for (int i = 0; i < content.length(); i++) {
                JSONObject block = content.getJSONObject(i);
                String type = block.optString("type");
                if (type.equals("text")) {
                    if (text.length() > 0) text.append("\n");
                    text.append(block.optString("text"));
                } else if (type.equals("tool_use")) {
                    JSONObject function = new JSONObject()
                        .put("name", block.optString("name"))
                        .put("arguments", block.optJSONObject("input") == null
                            ? "{}"
                            : block.getJSONObject("input").toString());
                    toolCalls.put(new JSONObject()
                        .put("id", block.optString("id"))
                        .put("type", "function")
                        .put("function", function));
                }
            }
        }

        String finishReason = response.optString("stop_reason", "end_turn");
        if (finishReason.equals("tool_use")) finishReason = "tool_calls";
        else if (finishReason.equals("max_tokens")) finishReason = "length";
        else finishReason = "stop";

        JSONObject message = new JSONObject()
            .put("role", "assistant")
            .put("content", text.length() == 0 ? JSONObject.NULL : text.toString());
        if (toolCalls.length() > 0) message.put("tool_calls", toolCalls);
        return new JSONObject()
            .put("choices", new JSONArray().put(new JSONObject()
                .put("message", message)
                .put("finish_reason", finishReason)));
    }

    private URL endpointFor(String baseUrl, boolean useAnthropic) throws Exception {
        if (baseUrl == null || baseUrl.trim().isEmpty() || baseUrl.length() > 2000) {
            throw new IllegalArgumentException("Enter an HTTPS AI API base URL in Settings.");
        }
        String normalizedBaseUrl = trimUrlEdges(baseUrl);
        URI uri;
        try {
            uri = new URI(normalizedBaseUrl);
        } catch (URISyntaxException error) {
            throw new IllegalArgumentException("The AI API URL contains invalid characters. Re-enter only the HTTPS base URL without quotes or spaces.", error);
        }
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null ||
            uri.getUserInfo() != null || uri.getQuery() != null || uri.getFragment() != null) {
            throw new IllegalArgumentException("The AI API URL must be an HTTPS URL without embedded credentials or query parameters.");
        }
        String path = uri.getRawPath() == null ? "" : uri.getRawPath().replaceAll("/+$", "");
        String endpointPath;
        if (useAnthropic) {
            endpointPath = path.endsWith("/messages")
                ? path
                : path.endsWith("/v1") ? path + "/messages" : path + "/v1/messages";
        } else {
            endpointPath = path.endsWith("/chat/completions")
                ? path
                : path + "/chat/completions";
        }
        return new URL(uri.getScheme() + "://" + uri.getRawAuthority() + endpointPath);
    }

    private String trimUrlEdges(String value) {
        String normalized = value;
        while (true) {
            int start = 0;
            int end = normalized.length();
            while (start < end && isUrlEdgeWhitespace(normalized.charAt(start))) start++;
            while (end > start && isUrlEdgeWhitespace(normalized.charAt(end - 1))) end--;
            normalized = normalized.substring(start, end);
            if (normalized.length() < 2) return normalized;
            char first = normalized.charAt(0);
            char last = normalized.charAt(normalized.length() - 1);
            if ((first == '"' && last == '"') || (first == '\'' && last == '\'')) {
                normalized = normalized.substring(1, normalized.length() - 1);
            } else {
                return normalized;
            }
        }
    }

    private boolean isUrlEdgeWhitespace(char value) {
        return Character.isWhitespace(value) || Character.isSpaceChar(value) ||
            Character.isISOControl(value) || Character.getType(value) == Character.FORMAT;
    }

    private byte[] readLimited(InputStream input, int limit) throws Exception {
        if (input == null) return new byte[0];
        try (InputStream stream = input; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int total = 0;
            int count;
            while ((count = stream.read(buffer)) != -1) {
                total += count;
                if (total > limit) throw new IllegalStateException("AI API response exceeded the 2 MiB limit.");
                output.write(buffer, 0, count);
            }
            return output.toByteArray();
        }
    }
}
