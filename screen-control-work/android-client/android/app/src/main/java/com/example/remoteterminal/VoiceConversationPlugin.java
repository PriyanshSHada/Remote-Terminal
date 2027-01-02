package com.example.remoteterminal;

import android.Manifest;
import android.content.Intent;
import android.content.Context;
import android.media.AudioManager;
import android.media.AudioDeviceInfo;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import androidx.core.content.ContextCompat;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.util.ArrayList;
import java.util.Locale;

@CapacitorPlugin(name = "VoiceConversation", permissions = {
    @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO })
})
public class VoiceConversationPlugin extends Plugin {
    private SpeechRecognizer recognizer;
    private PluginCall listeningCall;
    private PluginCall permissionCall;
    private PluginCall deferredListen;
    private boolean activityPaused;
    private boolean backgroundSession;
    private PluginCall sessionPermissionCall;
    private long recognitionGeneration;
    private TextToSpeech speech;
    private boolean speechReady;
    private String pendingSpeech;
    private long speechGeneration;
    private PluginCall speakingCall;
    private String utteranceId;

    private boolean hasHeadset() {
        AudioManager audio = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        try {
            if (audio == null) return false;
            for (AudioDeviceInfo device : audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                int type = device.getType();
                if (type == AudioDeviceInfo.TYPE_WIRED_HEADSET || type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES
                    || type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP || type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
                    || type == AudioDeviceInfo.TYPE_USB_HEADSET || type == AudioDeviceInfo.TYPE_BLE_HEADSET) return true;
            }
            return false;
        } catch (SecurityException error) {
            return false;
        }
    }

    @PluginMethod
    public void startBackgroundSession(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            if (sessionPermissionCall != null) { call.reject("Microphone permission request is already active."); return; }
            sessionPermissionCall = call;
            requestPermissionForAlias("microphone", call, "sessionMicrophoneResult");
            return;
        }
        beginBackgroundSession(call);
    }

    @PermissionCallback
    private void sessionMicrophoneResult(PluginCall call) {
        if (sessionPermissionCall != call) return;
        sessionPermissionCall = null;
        if (getPermissionState("microphone") != PermissionState.GRANTED) call.reject("Microphone permission is needed for voice conversation.");
        else beginBackgroundSession(call);
    }

    private void beginBackgroundSession(PluginCall call) {
        try {
            ContextCompat.startForegroundService(getContext(), new Intent(getContext(), VoiceSessionService.class));
            backgroundSession = true;
            call.resolve();
        } catch (Exception error) {
            call.reject("Could not start background voice conversation: " + error.getMessage());
        }
    }

    @PluginMethod
    public void stopBackgroundSession(PluginCall call) {
        backgroundSession = false;
        getContext().stopService(new Intent(getContext(), VoiceSessionService.class));
        call.resolve();
    }

    @PluginMethod
    public void canInterruptByVoice(PluginCall call) {
        JSObject result = new JSObject();
        boolean headphones = hasHeadset();
        result.put("available", headphones && SpeechRecognizer.isRecognitionAvailable(getContext()));
        result.put("headphones", headphones);
        call.resolve(result);
    }

    @PluginMethod
    public void listen(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            if (permissionCall != null) { call.reject("Voice input is already active."); return; }
            permissionCall = call;
            requestPermissionForAlias("microphone", call, "microphoneResult");
            return;
        }
        startListening(call);
    }

    @PermissionCallback
    private void microphoneResult(PluginCall call) {
        if (permissionCall != call) return;
        permissionCall = null;
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            call.reject("Microphone permission is needed for voice input.");
        } else {
            startListening(call);
        }
    }

    private void startListening(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (activityPaused && !backgroundSession) { deferredListen = call; return; }
            if (listeningCall != null) { call.reject("Voice input is already active."); return; }
            if (!SpeechRecognizer.isRecognitionAvailable(getContext())) { call.reject("No speech recognition service is available on this device."); return; }
            final boolean interruptSpeech = call.getBoolean("interruptSpeech", false);
            if (interruptSpeech && !hasHeadset()) { call.reject("Connect headphones for voice interruption."); return; }
            if (!interruptSpeech) stopSpeech();
            listeningCall = call;
            final long generation = ++recognitionGeneration;
            final boolean continuous = call.getBoolean("continuous", false);
            try {
                recognizer = SpeechRecognizer.createSpeechRecognizer(getContext());
                recognizer.setRecognitionListener(new RecognitionListener() {
                    @Override public void onReadyForSpeech(Bundle params) { }
                    @Override public void onBeginningOfSpeech() {
                        if (generation != recognitionGeneration || !interruptSpeech) return;
                        if (!hasHeadset()) { finishListening(null, "Headphones disconnected. Use the interrupt button or reconnect them."); return; }
                        stopSpeech(true);
                    }
                    @Override public void onRmsChanged(float rmsdB) { }
                    @Override public void onBufferReceived(byte[] buffer) { }
                    @Override public void onEndOfSpeech() { }
                    @Override public void onPartialResults(Bundle results) { }
                    @Override public void onEvent(int eventType, Bundle params) { }
                    @Override public void onError(int error) {
                        if (generation != recognitionGeneration) return;
                        if (continuous && (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT || error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY)) finishListening("", null);
                        else finishListening(null, recognitionError(error));
                    }
                    @Override public void onResults(Bundle results) {
                        if (generation != recognitionGeneration) return;
                        if (interruptSpeech && !hasHeadset()) { finishListening(null, "Headphones disconnected. Use the interrupt button or reconnect them."); return; }
                        ArrayList<String> matches = results == null ? null : results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                        String text = matches == null || matches.isEmpty() ? "" : matches.get(0);
                        if (text == null) text = "";
                        finishListening(text, text.trim().isEmpty() && !continuous ? "No speech was recognized. Please try again." : null);
                    }
                });
                Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                String selectedLanguage = call.getString("language", "");
                String language = "hi-IN".equals(selectedLanguage) || "en-IN".equals(selectedLanguage)
                    ? selectedLanguage : Locale.getDefault().toLanguageTag();
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, language);
                intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
                recognizer.startListening(intent);
                new Handler(Looper.getMainLooper()).postDelayed(() -> {
                    if (generation == recognitionGeneration && listeningCall != null) {
                        finishListening(continuous ? "" : null, continuous ? null : "Voice input timed out. Please try again.");
                    }
                }, 45_000);
            } catch (Exception error) {
                finishListening(null, "Could not start voice input: " + error.getMessage());
            }
        });
    }

    private String recognitionError(int error) {
        switch (error) {
            case SpeechRecognizer.ERROR_AUDIO: return "The microphone could not record audio.";
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS: return "Microphone permission is needed for voice input.";
            case SpeechRecognizer.ERROR_NETWORK:
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT: return "Speech recognition could not connect. Check your network and try again.";
            case SpeechRecognizer.ERROR_NO_MATCH:
            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT: return "No speech was recognized. Please try again.";
            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY: return "Speech recognition is busy. Please try again.";
            default: return "Speech recognition stopped. Please try again.";
        }
    }

    private void finishListening(String text, String error) {
        PluginCall call = listeningCall;
        listeningCall = null;
        recognitionGeneration++;
        if (recognizer != null) { recognizer.destroy(); recognizer = null; }
        if (call == null) return;
        if (error != null) call.reject(error);
        else { JSObject result = new JSObject(); result.put("text", text); call.resolve(result); }
    }

    @PluginMethod
    public void cancelListening(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (permissionCall != null) { permissionCall.reject("Voice input cancelled."); permissionCall = null; }
            if (deferredListen != null) { deferredListen.reject("Voice input cancelled."); deferredListen = null; }
            if (recognizer != null) recognizer.cancel();
            finishListening(null, "Voice input cancelled.");
            call.resolve();
        });
    }

    @PluginMethod
    public void speak(PluginCall call) {
        String text = call.getString("text", "").trim();
        if (text.isEmpty()) { call.reject("There is no message to speak."); return; }
        // Limit speech separately from the on-screen message.
        if (text.length() > 4000) text = text.substring(0, 4000);
        final String message = text;
        getActivity().runOnUiThread(() -> {
            stopSpeech();
            speakingCall = call;
            pendingSpeech = message;
            long generation = ++speechGeneration;
            if (speechReady && speech != null) {
                queueSpeech(generation);
                return;
            }
            if (speech != null) speech.shutdown();
            speech = new TextToSpeech(getContext(), status -> getActivity().runOnUiThread(() -> {
                if (generation != speechGeneration) return;
                if (status != TextToSpeech.SUCCESS || speech == null) { failSpeech("Text-to-speech is unavailable on this device."); return; }
                speechReady = true;
                speech.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                    @Override public void onStart(String id) { }
                    @Override public void onDone(String id) { getActivity().runOnUiThread(() -> finishSpeech(id, true, false)); }
                    @Override public void onError(String id) { getActivity().runOnUiThread(() -> { if (id.equals(utteranceId)) failSpeech("The device could not speak this message."); }); }
                });
                queueSpeech(generation);
            }));
        });
    }

    private void queueSpeech(long generation) {
        utteranceId = "agent-reply-" + generation;
        Locale voiceLanguage = pendingSpeech != null && pendingSpeech.matches("(?s).*[\\u0900-\\u097F].*")
            ? Locale.forLanguageTag("hi-IN") : Locale.getDefault();
        int languageResult = speech.setLanguage(voiceLanguage);
        if (languageResult == TextToSpeech.LANG_MISSING_DATA || languageResult == TextToSpeech.LANG_NOT_SUPPORTED) {
            speech.setLanguage(Locale.getDefault());
        }
        // Android engines do not consistently expose gender in voice names.
        // Prefer an explicitly labelled male voice, then use the engine default.
        Locale activeLanguage = speech.getVoice() != null ? speech.getVoice().getLocale() : voiceLanguage;
        Voice maleVoice = null;
        if (speech.getVoices() != null) {
            for (Voice voice : speech.getVoices()) {
                String name = voice.getName().toLowerCase(Locale.ROOT);
                if (voice.getLocale() == null || !voice.getLocale().getLanguage().equals(activeLanguage.getLanguage())
                    || !name.matches(".*(^|[^a-z])male([^a-z]|$).*") || name.contains("female")
                    || (voice.getFeatures() != null && voice.getFeatures().contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED))) continue;
                if (maleVoice == null || voice.getQuality() > maleVoice.getQuality()) maleVoice = voice;
            }
        }
        if (maleVoice != null) speech.setVoice(maleVoice);
        // This is a preference, not a reliable indicator of a voice's gender.
        speech.setPitch(maleVoice == null ? 0.85f : 1.0f);
        if (speech.speak(pendingSpeech, TextToSpeech.QUEUE_FLUSH, null, utteranceId) == TextToSpeech.ERROR) {
            failSpeech("The device could not speak this message.");
            return;
        }
        new Handler(Looper.getMainLooper()).postDelayed(() -> {
            if (generation == speechGeneration && speakingCall != null) {
                if (speech != null) speech.stop();
                failSpeech("Speech playback timed out.");
            }
        }, 120_000);
    }

    private void finishSpeech(String id, boolean completed, boolean interrupted) {
        if (speakingCall == null || (id != null && !id.equals(utteranceId))) return;
        PluginCall call = speakingCall;
        speakingCall = null;
        utteranceId = null;
        pendingSpeech = null;
        JSObject result = new JSObject();
        result.put("completed", completed);
        result.put("interrupted", interrupted);
        call.resolve(result);
    }

    private void failSpeech(String message) {
        PluginCall call = speakingCall;
        speakingCall = null;
        utteranceId = null;
        pendingSpeech = null;
        if (call != null) call.reject(message);
    }

    private void stopSpeech() {
        stopSpeech(false);
    }

    private void stopSpeech(boolean interrupted) {
        speechGeneration++;
        if (speech != null) speech.stop();
        finishSpeech(null, false, interrupted);
    }

    @PluginMethod
    public void stopSpeaking(PluginCall call) {
        getActivity().runOnUiThread(() -> { stopSpeech(); call.resolve(); });
    }

    @Override
    protected void handleOnResume() {
        activityPaused = false;
        PluginCall deferred = deferredListen;
        deferredListen = null;
        if (deferred != null) startListening(deferred);
        super.handleOnResume();
    }

    @Override
    protected void handleOnPause() {
        activityPaused = true;
        getActivity().runOnUiThread(() -> {
            if (!backgroundSession) {
                if (recognizer != null) { recognizer.cancel(); finishListening(null, "Voice input stopped when the app was paused."); }
                stopSpeech();
            }
        });
        super.handleOnPause();
    }

    @Override
    protected void handleOnDestroy() {
        backgroundSession = false;
        getContext().stopService(new Intent(getContext(), VoiceSessionService.class));
        getActivity().runOnUiThread(() -> {
            if (permissionCall != null) { permissionCall.reject("Voice input stopped."); permissionCall = null; }
            if (deferredListen != null) { deferredListen.reject("Voice input stopped."); deferredListen = null; }
            finishListening(null, "Voice input stopped.");
            stopSpeech();
            if (speech != null) { speech.shutdown(); speech = null; speechReady = false; }
        });
        super.handleOnDestroy();
    }
}
