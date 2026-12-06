package com.gundil.nvr;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.widget.TextView;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.security.MessageDigest;
import java.util.Arrays;

/**
 * Self update. The portal serves the app (public/download/gundil-nvr.apk) and
 * its version (/api/app/android). When the portal has a newer build, the app
 * asks, downloads it from the portal over the trusted connection, checks the
 * SHA-256 and that the signing key is the app's own, and hands it to Android's
 * installer (the user confirms there).
 */
final class Updater {
    private static final long CHECK_EVERY_MS = 3600 * 1000L;   // every hour (and the App update button)
    private static final String ACTION = "com.gundil.nvr.INSTALL_STATUS";
    private final Activity activity;
    private final SharedPreferences prefs;
    private final Trust trust;
    private File pending;            // downloaded and checked, waiting for the install permission
    private boolean busy;

    Updater(Activity activity, SharedPreferences prefs, Trust trust) {
        this.activity = activity;
        this.prefs = prefs;
        this.trust = trust;
    }

    private final android.os.Handler hourly = new android.os.Handler(android.os.Looper.getMainLooper());
    private String hourlyOrigin;
    private final Runnable hourlyCheck = new Runnable() {
        public void run() {
            if (hourlyOrigin != null) check(hourlyOrigin, false);
            hourly.postDelayed(this, CHECK_EVERY_MS);
        }
    };

    /** Checks now (if due) and then every hour while the app is open. */
    void startHourly(String origin) {
        hourlyOrigin = origin;
        hourly.removeCallbacks(hourlyCheck);
        hourly.post(hourlyCheck);
    }

    void stopHourly() { hourly.removeCallbacks(hourlyCheck); }

    /** At most once an hour, unless `now`. Off the main thread. */
    void check(String origin, boolean now) {
        if (busy) return;
        long last = prefs.getLong("updateChecked", 0);
        if (!now && System.currentTimeMillis() - last < CHECK_EVERY_MS) return;
        busy = true;
        new Thread(() -> {
            try {
                JSONObject info = new JSONObject(new String(get(origin + "/api/app/android", 16 * 1024), "UTF-8"));
                prefs.edit().putLong("updateChecked", System.currentTimeMillis()).apply();
                int code = info.getInt("versionCode");
                if (code <= BuildConfig.VERSION_CODE || code == prefs.getInt("updateSkipped", 0)) { busy = false; return; }
                activity.runOnUiThread(() -> ask(origin, info));
            } catch (Exception e) {
                busy = false;    // no update information (older portal, offline): try later
            }
        }).start();
    }

    /** After the user allowed installs from this app in the system settings. */
    void resume() {
        if (pending != null && canInstall()) {
            File f = pending;
            pending = null;
            install(f);
        }
    }

    private void ask(String origin, JSONObject info) {
        String name = info.optString("versionName", "?");
        new AlertDialog.Builder(activity)
                .setTitle("Update Gundil NVR")
                .setMessage("Version " + name + " is on the portal (this app: " + BuildConfig.VERSION_NAME + "). Install it now?")
                .setPositiveButton("Update", (d, w) -> download(origin, info))
                .setNegativeButton("Later", (d, w) -> busy = false)
                .setNeutralButton("Skip this version", (d, w) -> {
                    prefs.edit().putInt("updateSkipped", info.optInt("versionCode")).apply();
                    busy = false;
                })
                .setOnCancelListener(d -> busy = false)
                .show();
    }

    private void download(String origin, JSONObject info) {
        TextView text = new TextView(activity);
        int pad = Math.round(24 * activity.getResources().getDisplayMetrics().density);
        text.setPadding(pad, pad / 2, pad, 0);
        text.setText("Downloading …");
        AlertDialog progress = new AlertDialog.Builder(activity).setTitle("Update Gundil NVR").setView(text).setCancelable(false).show();
        new Thread(() -> {
            try {
                File f = new File(activity.getCacheDir(), "update.apk");
                MessageDigest sha = MessageDigest.getInstance("SHA-256");
                HttpURLConnection c = trust.open(origin + info.optString("url", "/download/gundil-nvr.apk"));
                try {
                    if (c.getResponseCode() != 200) throw new Exception("HTTP " + c.getResponseCode());
                    long total = c.getContentLengthLong(), done = 0;
                    try (InputStream in = c.getInputStream(); OutputStream out = new FileOutputStream(f)) {
                        byte[] buf = new byte[16384];
                        int n, shown = -1;
                        while ((n = in.read(buf)) > 0) {
                            out.write(buf, 0, n);
                            sha.update(buf, 0, n);
                            done += n;
                            if (done > 200L * 1024 * 1024) throw new Exception("File too big");
                            int pct = total > 0 ? (int) (done * 100 / total) : -1;
                            if (pct != shown) {
                                shown = pct;
                                final int p = pct;
                                activity.runOnUiThread(() -> text.setText(p >= 0 ? "Downloading … " + p + "%" : "Downloading …"));
                            }
                        }
                    }
                } finally { c.disconnect(); }
                if (!hex(sha.digest()).equalsIgnoreCase(info.getString("sha256"))) throw new Exception("The download is damaged (checksum)");
                checkSignature(f);
                activity.runOnUiThread(() -> { progress.dismiss(); install(f); });
            } catch (Exception e) {
                activity.runOnUiThread(() -> {
                    progress.dismiss();
                    busy = false;
                    new AlertDialog.Builder(activity).setTitle("Update failed").setMessage(e.getMessage()).setPositiveButton("OK", null).show();
                });
            }
        }).start();
    }

    /** "Install unknown apps" for this app (Android 8+); before, one setting for all apps, asked by the installer. */
    private boolean canInstall() {
        return Build.VERSION.SDK_INT < 26 || activity.getPackageManager().canRequestPackageInstalls();
    }

    // Android refuses an update with another key too; this gives a clear message first.
    private void checkSignature(File f) throws Exception {
        String me = activity.getPackageName();
        Signature[] a = signers(activity.getPackageManager().getPackageInfo(me, signFlag()));
        PackageInfo theirs = activity.getPackageManager().getPackageArchiveInfo(f.getPath(), signFlag());
        if (theirs == null || !me.equals(theirs.packageName)) throw new Exception("The download is not a Gundil NVR app");
        Signature[] b = signers(theirs);
        if (b == null || !Arrays.equals(a, b)) throw new Exception("The new app has another signing key: install it by hand");
    }

    @SuppressWarnings("deprecation")
    private static int signFlag() { return Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES; }

    @SuppressWarnings("deprecation")
    private static Signature[] signers(PackageInfo p) {
        if (Build.VERSION.SDK_INT >= 28) return p.signingInfo == null ? null : p.signingInfo.getApkContentsSigners();
        return p.signatures;   // Android 7-8.1
    }

    private void install(File f) {
        PackageManager pm = activity.getPackageManager();
        if (!canInstall()) {
            pending = f;
            new AlertDialog.Builder(activity)
                    .setTitle("Allow updates")
                    .setMessage("Android asks once: allow Gundil NVR to install its updates (Install unknown apps).")
                    .setPositiveButton("Open settings", (d, w) -> activity.startActivity(
                            new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + activity.getPackageName()))))
                    .setNegativeButton("Later", (d, w) -> { pending = null; busy = false; })
                    .show();
            return;
        }
        try {
            PackageInstaller pi = pm.getPackageInstaller();
            PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
            params.setAppPackageName(activity.getPackageName());
            if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
            int id = pi.createSession(params);
            try (PackageInstaller.Session s = pi.openSession(id)) {
                try (InputStream in = new FileInputStream(f); OutputStream out = s.openWrite("app.apk", 0, f.length())) {
                    byte[] buf = new byte[65536];
                    int n;
                    while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    s.fsync(out);
                }
                listen();
                Intent i = new Intent(ACTION).setPackage(activity.getPackageName());
                PendingIntent p = PendingIntent.getBroadcast(activity, id, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE);
                s.commit(p.getIntentSender());
            }
        } catch (Exception e) {
            busy = false;
            new AlertDialog.Builder(activity).setTitle("Update failed").setMessage(e.getMessage()).setPositiveButton("OK", null).show();
        }
    }

    private BroadcastReceiver receiver;

    // Android 7 has no receiver flags: the signature permission keeps other apps out.
    @android.annotation.SuppressLint("UnspecifiedRegisterReceiverFlag")
    private void listen() {
        if (receiver != null) return;
        receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context ctx, Intent intent) {
                int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
                if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                    Intent confirm = Build.VERSION.SDK_INT >= 33 ? intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent.class) : legacyIntent(intent);
                    if (confirm != null) activity.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                    return;
                }
                busy = false;
                if (status != PackageInstaller.STATUS_SUCCESS) {
                    String msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
                    if (status == PackageInstaller.STATUS_FAILURE_ABORTED) return;   // the user said no
                    new AlertDialog.Builder(activity).setTitle("Update failed").setMessage(msg == null ? "Error " + status : msg).setPositiveButton("OK", null).show();
                }
            }
        };
        IntentFilter filter = new IntentFilter(ACTION);
        if (Build.VERSION.SDK_INT >= 26) activity.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED);   // Android 8-12 ignore the flag
        else activity.registerReceiver(receiver, filter, "com.gundil.nvr.permission.INSTALL_STATUS", null);   // Android 7: only this app
    }

    @SuppressWarnings("deprecation")
    private static Intent legacyIntent(Intent i) { return i.getParcelableExtra(Intent.EXTRA_INTENT); }

    void close() {
        stopHourly();
        if (receiver != null) { try { activity.unregisterReceiver(receiver); } catch (Exception ignored) { } receiver = null; }
    }

    private byte[] get(String url, int max) throws Exception {
        HttpURLConnection c = trust.open(url);
        try {
            if (c.getResponseCode() != 200) throw new Exception("HTTP " + c.getResponseCode());
            try (InputStream in = c.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    if (out.size() > max) throw new Exception("Too big");
                }
                return out.toByteArray();
            }
        } finally { c.disconnect(); }
    }

    private static String hex(byte[] d) {
        StringBuilder sb = new StringBuilder();
        for (byte b : d) sb.append(String.format("%02x", b));
        return sb.toString();
    }
}
