package com.example.remoteterminal;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        registerPlugin(ScreenViewPlugin.class);
        registerPlugin(AiProviderPlugin.class);
        registerPlugin(RemoteDownloadsPlugin.class);
        registerPlugin(VoiceConversationPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
