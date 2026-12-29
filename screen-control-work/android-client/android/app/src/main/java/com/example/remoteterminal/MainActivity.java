package com.example.remoteterminal;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        registerPlugin(AiProviderPlugin.class);
        registerPlugin(RemoteDownloadsPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
