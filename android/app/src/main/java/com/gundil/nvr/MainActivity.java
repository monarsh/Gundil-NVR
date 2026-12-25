package com.gundil.nvr;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.media.RingtoneManager;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.inputmethod.EditorInfo;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONObject;

import java.security.cert.X509Certificate;

/**
 * Gundil NVR: the portal in a WebView.
 * - First start: the user types the server address.
 * - The portal's own certificate (local addresses) is trusted after the user
 *   checks its fingerprint (Trust).
 * - Microphone for talking through cameras; full screen video.
 * - Fingerprint sign-in through the phone's Keystore (Passkeys), also on an IP
 *   address. The portal page uses window.GundilApp when it is there.
 */
public class MainActivity extends Activity {
    private static final int MIC_REQUEST = 1;
    private static final int NOTIFY_REQUEST = 2;
    private static final int REQ_SOUND = 3;
    private SharedPreferences prefs;
    private Trust trust;
    private Passkeys passkeys;
    private Updater updater;
    private WebView web;
    private FrameLayout root;
    private String origin;               // e.g. https://192.168.70.2
    private PermissionRequest pendingMic;
    private View fullscreen;
    private WebChromeClient.CustomViewCallback fullscreenDone;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences("gundil", MODE_PRIVATE);
        trust = new Trust(prefs);
        passkeys = Passkeys.supported() ? new Passkeys(this, prefs) : null;   // Android 11+
        updater = new Updater(this, prefs, trust);
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#111418"));
        setContentView(root);
        // Android 15 draws apps under the system bars: keep the page clear of them.
        // Before Android 11 apps are not drawn there (and these calls do not exist).
        if (Build.VERSION.SDK_INT >= 30) {
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets i = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime());
                v.setPadding(i.left, i.top, i.right, i.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        origin = prefs.getString("server", null);
        AlarmService.start(this);   // alarm notifications, when this phone turned them on
        if (origin == null) showSetup(null);
        else connect();
    }

    // ---------- server address ----------
    private static String normalize(String s) {
        s = s.trim();
        if (s.isEmpty()) return null;
        if (!s.contains("://")) s = "https://" + s;
        Uri u = Uri.parse(s);
        if (u.getHost() == null || !("https".equals(u.getScheme()) || "http".equals(u.getScheme()))) return null;
        return u.getScheme() + "://" + u.getAuthority();
    }

    private void showSetup(String message) {
        destroyWeb();
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_VERTICAL);
        int pad = dp(28);
        box.setPadding(pad, pad, pad, pad);
        TextView title = text("Gundil NVR", 26, true);
        TextView hint = text("Portal address, for example https://192.168.70.2 or https://cams.example.com", 15, false);
        EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setImeOptions(EditorInfo.IME_ACTION_GO);
        input.setTextColor(Color.WHITE);
        input.setHintTextColor(Color.GRAY);
        input.setHint("https://192.168.70.2");
        if (origin != null) input.setText(origin);
        TextView error = text(message == null ? "" : message, 14, false);
        error.setTextColor(Color.parseColor("#FF8A80"));
        Button go = new Button(this);
        go.setText("Connect");
        Runnable submit = () -> {
            String o = normalize(input.getText().toString());
            if (o == null) { error.setText("Type the portal address."); return; }
            origin = o;
            if (!o.equals(prefs.getString("server", null))) {
                // Another portal: its alarms need a key from that portal.
                AlarmService.turnOff(MainActivity.this);
            }
            prefs.edit().putString("server", o).apply();
            connect();
        };
        go.setOnClickListener(v -> submit.run());
        input.setOnEditorActionListener((v, a, e) -> { submit.run(); return true; });
        box.addView(title);
        box.addView(space());
        box.addView(hint);
        box.addView(input);
        box.addView(error);
        box.addView(go);
        root.removeAllViews();
        root.addView(box);
    }

    private void showMessage(String message) {
        destroyWeb();
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_VERTICAL);
        int pad = dp(28);
        box.setPadding(pad, pad, pad, pad);
        box.addView(text(origin, 18, true));
        box.addView(space());
        box.addView(text(message, 15, false));
        box.addView(space());
        Button retry = new Button(this);
        retry.setText("Try again");
        retry.setOnClickListener(v -> connect());
        Button change = new Button(this);
        change.setText("Change portal address");
        change.setOnClickListener(v -> showSetup(null));
        box.addView(retry);
        box.addView(change);
        root.removeAllViews();
        root.addView(box);
    }

    // ---------- certificate, then the page ----------
    private void connect() {
        root.removeAllViews();
        TextView wait = text("Connecting to " + origin + " …", 15, false);
        wait.setGravity(Gravity.CENTER);
        root.addView(wait, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        final String o = origin;
        new Thread(() -> {
            Trust.Result r = trust.check(o);
            runOnUiThread(() -> {
                if (!o.equals(origin)) return;
                if (r.ok) { openPortal(); updater.startHourly(o); }
                else if (r.offer != null) askTrust(r.offer);
                else showMessage(r.error);
            });
        }).start();
    }

    private void askTrust(X509Certificate root) {
        TextView body = text("This portal uses its own certificate. Check that this fingerprint is the same as in the portal, "
                + "Settings → HTTPS on the local network (or the \"Stop the browser warning\" link on the sign-in page of a computer):\n\n"
                + Trust.fingerprint(root), 14, false);
        body.setTextIsSelectable(true);
        body.setPadding(dp(24), dp(12), dp(24), 0);
        new AlertDialog.Builder(this)
                .setTitle("Trust this portal?")
                .setView(body)
                .setPositiveButton("Trust", (d, w) -> {
                    try { trust.save(origin, root); connect(); } catch (Exception e) { showMessage(e.getMessage()); }
                })
                .setNegativeButton("Cancel", (d, w) -> showMessage("The certificate was not trusted."))
                .setCancelable(false)
                .show();
    }

    private void openPortal() {
        destroyWeb();
        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#111418"));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportMultipleWindows(false);
        s.setUserAgentString(s.getUserAgentString() + " GundilNVR-Android/" + BuildConfig.VERSION_NAME);
        CookieManager.getInstance().setAcceptCookie(true);
        web.addJavascriptInterface(new Bridge(), "GundilApp");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (origin.equals(u.getScheme() + "://" + u.getAuthority())) return false;
                // Other sites (help links): the phone's browser.
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) { }
                return true;
            }

            @Override
            public void onReceivedSslError(WebView v, SslErrorHandler handler, SslError error) {
                X509Certificate leaf = Trust.leafOf(error.getCertificate());
                String url = error.getUrl();
                Uri u = Uri.parse(url);
                if (leaf == null || !origin.equals(u.getScheme() + "://" + u.getAuthority())) { handler.cancel(); return; }
                // Same server and the saved root: proceed. Checked off the main thread.
                new Thread(() -> {
                    boolean ok = trust.serverMatches(origin, leaf);
                    runOnUiThread(() -> {
                        if (ok) handler.proceed();
                        else { handler.cancel(); connect(); }
                    });
                }).start();
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame()) showMessage("Cannot open the portal: " + err.getDescription());
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest req) {
                runOnUiThread(() -> {
                    boolean mic = false;
                    for (String r : req.getResources()) if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) mic = true;
                    Uri u = req.getOrigin();
                    if (!mic || !origin.equals(u.getScheme() + "://" + u.getAuthority())) { req.deny(); return; }
                    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        req.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                    } else {
                        pendingMic = req;
                        requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, MIC_REQUEST);
                    }
                });
            }

            @Override
            public void onShowCustomView(View view, CustomViewCallback done) {
                if (fullscreen != null) { done.onCustomViewHidden(); return; }
                fullscreen = view;
                fullscreenDone = done;
                root.addView(view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                systemBars(false);
            }

            @Override
            public void onHideCustomView() { leaveFullscreen(); }
        });
        root.removeAllViews();
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        web.loadUrl(origin + "/");
    }

    private void leaveFullscreen() {
        if (fullscreen == null) return;
        root.removeView(fullscreen);
        fullscreen = null;
        systemBars(true);
        if (fullscreenDone != null) fullscreenDone.onCustomViewHidden();
        fullscreenDone = null;
    }

    /** Shows or hides the status and navigation bars (full-screen video). */
    @SuppressWarnings("deprecation")
    private void systemBars(boolean show) {
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = getWindow().getInsetsController();
            if (c == null) return;
            if (show) c.show(WindowInsets.Type.systemBars());
            else {
                c.hide(WindowInsets.Type.systemBars());
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(show ? 0
                    : View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
        }
    }

    // Split screen: the page stays visible next to another app, so it keeps running.
    private boolean isInMultiWindow() { return Build.VERSION.SDK_INT >= 24 && isInMultiWindowMode(); }

    private void destroyWeb() {
        if (web == null) return;
        root.removeView(web);
        web.destroy();
        web = null;
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] results) {
        if (code != MIC_REQUEST || pendingMic == null) return;   // NOTIFY_REQUEST: the page shows the answer (alarmsState)
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
            pendingMic.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        } else {
            pendingMic.deny();
        }
        pendingMic = null;
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (fullscreen != null) { leaveFullscreen(); return; }
        if (web != null && web.canGoBack()) { web.goBack(); return; }
        super.onBackPressed();
    }

    // Power: in the background the page is hidden (WebView.onPause): its timers
    // check document.hidden, and live video stops after 15 s (public/app.js).
    // 30 s after the app leaves the screen, every JavaScript timer stops too.
    private final android.os.Handler idle = new android.os.Handler(android.os.Looper.getMainLooper());
    private final Runnable pauseTimers = () -> { if (web != null) web.pauseTimers(); };

    @Override
    protected void onStart() {
        super.onStart();
        idle.removeCallbacks(pauseTimers);
        if (web != null) web.resumeTimers();
    }

    @Override
    protected void onStop() {
        super.onStop();
        idle.postDelayed(pauseTimers, 30_000);
    }

    /** Android 7: the sound picked for alarm notifications. */
    @Override
    @SuppressWarnings("deprecation")
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == REQ_SOUND && result == RESULT_OK && data != null) {
            AlarmService.setSound(this, data.getParcelableExtra(RingtoneManager.EXTRA_RINGTONE_PICKED_URI));
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
        updater.resume();
        if (web != null && origin != null) updater.startHourly(origin);
    }

    @Override
    protected void onDestroy() {
        idle.removeCallbacksAndMessages(null);
        updater.close();
        super.onDestroy();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (web != null && !isInMultiWindow()) web.onPause();
        updater.stopHourly();
        CookieManager.getInstance().flush();
    }

    // ---------- the page's bridge: window.GundilApp ----------
    private class Bridge {
        @JavascriptInterface
        public String version() { return BuildConfig.VERSION_NAME; }

        @JavascriptInterface
        public void changeServer() { runOnUiThread(() -> showSetup(null)); }

        /** Look for a newer app on the portal now (not only every 6 hours). */
        @JavascriptInterface
        public void checkUpdate() { runOnUiThread(() -> { if (origin != null) updater.check(origin, true); }); }

        // ---------- alarm notifications (AlarmService) ----------
        /** JSON: { on, phoneId, status, permission, battery }. */
        @JavascriptInterface
        public String alarmsState() { return AlarmService.state(MainActivity.this).toString(); }

        /** The page got this phone's key from the portal (POST /api/alarm-phones). */
        @JavascriptInterface
        public void alarmsOn(String key, String phoneId) {
            if (key == null || !key.matches("[0-9a-f]{16}\\.[A-Za-z0-9_-]{20,100}") || phoneId == null || !key.startsWith(phoneId + ".")) return;
            runOnUiThread(() -> {
                if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFY_REQUEST);
                }
                AlarmService.turnOn(MainActivity.this, key, phoneId);
            });
        }

        /** Returns the phone id, for the page to remove it in the portal. */
        @JavascriptInterface
        public String alarmsOff() { return AlarmService.turnOff(MainActivity.this); }

        @JavascriptInterface
        public void alarmsTest() { AlarmService.showTest(MainActivity.this); }

        /** Choose the alarm notification sound: Android 8+ opens the "Alarms" channel's
         *  settings (Sound); Android 7 opens the phone's sound picker. */
        @JavascriptInterface
        public void alarmsSound() {
            runOnUiThread(() -> {
                try {
                    if (Build.VERSION.SDK_INT >= 26) {
                        AlarmService.channels(MainActivity.this);
                        startActivity(new Intent(android.provider.Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                                .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, getPackageName())
                                .putExtra(android.provider.Settings.EXTRA_CHANNEL_ID, AlarmService.CH_ALARM));
                    } else {
                        startActivityForResult(new Intent(RingtoneManager.ACTION_RINGTONE_PICKER)
                                .putExtra(RingtoneManager.EXTRA_RINGTONE_TYPE, RingtoneManager.TYPE_NOTIFICATION)
                                .putExtra(RingtoneManager.EXTRA_RINGTONE_TITLE, "Alarm notification sound")
                                .putExtra(RingtoneManager.EXTRA_RINGTONE_SHOW_DEFAULT, true)
                                .putExtra(RingtoneManager.EXTRA_RINGTONE_SHOW_SILENT, true)
                                .putExtra(RingtoneManager.EXTRA_RINGTONE_EXISTING_URI, AlarmService.sound(MainActivity.this)), REQ_SOUND);
                    }
                } catch (Exception ignored) { }
            });
        }

        /** The app's page in the phone settings: battery, background use, notifications. */
        @JavascriptInterface
        public void alarmsAppSettings() {
            runOnUiThread(() -> {
                try {
                    startActivity(new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName())));
                } catch (Exception ignored) { }
            });
        }

        /** Asks Android to let the alarm service run without battery limits. */
        @JavascriptInterface
        public void alarmsBattery() {
            if (Build.VERSION.SDK_INT < 23) return;
            runOnUiThread(() -> {
                try {
                    startActivity(new Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName())));
                } catch (Exception e) {
                    try { startActivity(new Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)); } catch (Exception ignored) { }
                }
            });
        }

        /** Fingerprint sign-in: Android 11 and newer only. */
        @JavascriptInterface
        public boolean passkeysAvailable() { return passkeys != null && passkeys.hasBiometric(); }

        /** The portal saved the new key: returns the ids (JSON array) of the keys it replaced. */
        @JavascriptInterface
        public String passkeyAdded(String id) { return passkeys == null ? "[]" : passkeys.added(id).toString(); }

        /** The portal does not know this key: remove it from the phone. */
        @JavascriptInterface
        public void forgetPasskey(String id) { if (passkeys != null) passkeys.forget(id); }

        /** kind: "create" or "get"; the answer comes back through window.__gundilAppDone(id, error, result). */
        @JavascriptInterface
        public void passkey(String kind, String optionsJson, int id) {
            runOnUiThread(() -> {
                if (web == null) return;
                String url = web.getUrl();
                Uri u = url == null ? null : Uri.parse(url);
                String pageOrigin = u == null ? "" : u.getScheme() + "://" + u.getAuthority();
                Passkeys.Done done = new Passkeys.Done() {
                    public void ok(JSONObject r) { reply(id, null, r); }
                    public void fail(String name, String msg) {
                        try { reply(id, new JSONObject().put("name", name).put("message", msg), null); } catch (Exception ignored) { }
                    }
                };
                if (!origin.equals(pageOrigin)) { done.fail("SecurityError", "Wrong page"); return; }
                if (passkeys == null) { done.fail("NotSupportedError", "Fingerprint sign-in needs Android 11 or newer"); return; }
                try {
                    JSONObject o = new JSONObject(optionsJson);
                    if ("create".equals(kind)) passkeys.create(o, pageOrigin, done);
                    else passkeys.get(o, pageOrigin, done);
                } catch (Exception e) {
                    done.fail("UnknownError", e.getMessage());
                }
            });
        }
    }

    private void reply(int id, JSONObject error, JSONObject result) {
        if (web == null) return;
        web.evaluateJavascript("window.__gundilAppDone && window.__gundilAppDone(" + id + "," + error + "," + result + ")", null);
    }

    // ---------- small view helpers ----------
    private TextView text(String s, int sp, boolean bold) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(sp);
        t.setTextColor(Color.WHITE);
        if (bold) t.setTypeface(t.getTypeface(), android.graphics.Typeface.BOLD);
        return t;
    }

    private View space() {
        View v = new View(this);
        v.setLayoutParams(new LinearLayout.LayoutParams(1, dp(16)));
        return v;
    }

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }
}
