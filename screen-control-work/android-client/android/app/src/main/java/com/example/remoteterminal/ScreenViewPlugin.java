package com.example.remoteterminal;

import android.content.pm.ActivityInfo;
import android.view.View;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "ScreenView")
public class ScreenViewPlugin extends Plugin {
    private boolean active = false;
    private int previousOrientation;
    private int previousVisibility;
    private OnBackPressedCallback backCallback;

    @Override
    public void load() {
        backCallback = new OnBackPressedCallback(false) {
            @Override
            public void handleOnBackPressed() {
                notifyListeners("exitRequested", new JSObject());
            }
        };
        getActivity().getOnBackPressedDispatcher().addCallback(getActivity(), backCallback);
    }

    @PluginMethod
    public void setImmersive(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        getActivity().runOnUiThread(() -> {
            View decor = getActivity().getWindow().getDecorView();
            if (enabled && !active) {
                previousOrientation = getActivity().getRequestedOrientation();
                previousVisibility = decor.getSystemUiVisibility();
                active = true;
                backCallback.setEnabled(true);
                getActivity().setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
                decor.setSystemUiVisibility(previousVisibility | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
            } else if (!enabled && active) {
                active = false;
                backCallback.setEnabled(false);
                decor.setSystemUiVisibility(previousVisibility);
                getActivity().setRequestedOrientation(previousOrientation);
            }
            call.resolve(new JSObject());
        });
    }

    @Override
    protected void handleOnDestroy() {
        if (active && getActivity() != null) {
            getActivity().getWindow().getDecorView().setSystemUiVisibility(previousVisibility);
            getActivity().setRequestedOrientation(previousOrientation);
            active = false;
        }
        super.handleOnDestroy();
    }
}
