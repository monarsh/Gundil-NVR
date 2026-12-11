package com.gundil.nvr;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Starts the alarm service again after a phone restart and after an app update. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent intent) {
        String a = intent.getAction();
        if (Intent.ACTION_BOOT_COMPLETED.equals(a) || Intent.ACTION_MY_PACKAGE_REPLACED.equals(a)) AlarmService.start(c);
    }
}
