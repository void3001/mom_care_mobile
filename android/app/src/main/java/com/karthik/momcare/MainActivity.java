package com.karthik.momcare;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        MomCareUpdaterPlugin.clearStaleOtaIfApkNewer(this);
        registerPlugin(MomCareUpdaterPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
