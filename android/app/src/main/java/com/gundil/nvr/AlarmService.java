package com.gundil.nvr;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.text.DateFormat;
import java.util.Date;

/**
 * Alarm notifications. A foreground service asks the portal for alarms
 * (GET /api/alarms, a long poll of up to 10 min with a space every 110 s) with
 * this phone's own key, and shows each alarm as a notification with the alarm
 * sound and the picture.
 *
 * Power: one quiet connection; the radio wakes only for the space every 110 s
 * and for alarms. With no network the service sleeps until Android reports one
 * (no retries); a new network (Wi-Fi to mobile) reconnects at once. A short
 * wake lock holds the CPU only while an alarm is shown.
 *
 * Off hours (app 1.6.0-rc.3): when no alarm rule of the account is in its days
 * and hours, the portal answers quietSec. The app closes the connection and
 * sleeps (no radio, no CPU) until an exact AlarmManager wake-up, a minute
 * before the next rule starts, at most an hour. The space comes every 280 s on
 * Wi-Fi and every 110 s on mobile data (mobile networks close quiet
 * connections sooner).
 * The page turns it on and off (MainActivity.Bridge); it starts again after a
 * phone restart and after an app update (BootReceiver).
 *
 * Preferences ("gundil"): alarmKey, alarmPhoneId, alarmSeq, alarmBoot, alarmStatus.
 */
public class AlarmService extends Service {
    // The phone's notification sound (app 1.6.0-rc.2). A channel's sound cannot change once
    // made, so this is a new channel; the old one ("alarm", the alarm clock sound) is deleted.
    static final String CH_ALARM = "alarm-notification";
    private static final String CH_ALARM_OLD = "alarm";
    static final String CH_WATCH = "alarm-watch";
    private static final int ID_WATCH = 1;
    private static final int ID_STOPPED = 2;
    private static final int ID_TEST = 3;
    private static final long MAX_BACKOFF_MS = 5 * 60_000;
    private static final int WAIT_SEC = 600;          // the portal answers within 10 min
    private static final int BEAT_WIFI_SEC = 280;     // the portal sends a space this often on Wi-Fi
    private static final int BEAT_MOBILE_SEC = 110;   // and on mobile data (metered)
    private static final int READ_SLACK_MS = 60_000;  // no space this long after a beat: the connection is dead

    private volatile boolean running;
    private Thread worker;
    private volatile HttpURLConnection current;
    private SharedPreferences prefs;
    private Trust trust;
    private final Object netLock = new Object();
    private volatile boolean networkUp = true;
    private volatile boolean dropped;   // the connection was closed on purpose (network change)
    private Network network;
    private ConnectivityManager.NetworkCallback netCallback;
    private volatile boolean woken;     // the AlarmManager wake-up of the off hours came
    private android.content.BroadcastReceiver wakeReceiver;
    private PendingIntent wakeIntent;

    // ---------- turning on and off (from the page) ----------
    static boolean isOn(Context c) { return prefs(c).getString("alarmKey", null) != null; }

    static void turnOn(Context c, String key, String phoneId) {
        prefs(c).edit().putString("alarmKey", key).putString("alarmPhoneId", phoneId)
                .remove("alarmSeq").remove("alarmBoot").putString("alarmStatus", "Connecting …").apply();
        start(c);
    }

    /** Returns the phone id the portal knows, so the page can remove it there. */
    static String turnOff(Context c) {
        String id = prefs(c).getString("alarmPhoneId", null);
        prefs(c).edit().remove("alarmKey").remove("alarmPhoneId").remove("alarmSeq").remove("alarmBoot").remove("alarmStatus").apply();
        c.stopService(new Intent(c, AlarmService.class));
        return id;
    }

    static void start(Context c) {
        if (!isOn(c)) return;
        Intent i = new Intent(c, AlarmService.class);
        try {
            if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i);
            else c.startService(i);
        } catch (Exception e) {
            // Android 12+ may refuse a start from the background; the next app start tries again.
            prefs(c).edit().putString("alarmStatus", "Not running: open the app").apply();
        }
    }

    static JSONObject state(Context c) {
        JSONObject o = new JSONObject();
        try {
            SharedPreferences p = prefs(c);
            o.put("on", isOn(c));
            o.put("phoneId", p.getString("alarmPhoneId", null));
            o.put("status", p.getString("alarmStatus", ""));
            NotificationManager nm = (NotificationManager) c.getSystemService(NOTIFICATION_SERVICE);
            o.put("permission", Build.VERSION.SDK_INT < 24 || nm.areNotificationsEnabled());
            PowerManager pm = (PowerManager) c.getSystemService(POWER_SERVICE);
            if (Build.VERSION.SDK_INT >= 23) o.put("battery", pm.isIgnoringBatteryOptimizations(c.getPackageName()));
            if (Build.VERSION.SDK_INT >= 28) {
                android.app.ActivityManager am = (android.app.ActivityManager) c.getSystemService(ACTIVITY_SERVICE);
                o.put("restricted", am.isBackgroundRestricted());
            }
            o.put("maker", Build.MANUFACTURER);
            o.put("sound", soundName(c));
        } catch (Exception ignored) { }
        return o;
    }

    private static SharedPreferences prefs(Context c) { return c.getSharedPreferences("gundil", MODE_PRIVATE); }

    // ---------- the alarm sound ----------
    // Android 8+: the sound of the "Alarms" channel, which the person chooses in the
    // channel's settings (any phone sound, or their own file where the phone offers it).
    // Android 7: no channels; the sound chosen in the app's sound picker.
    static Uri sound(Context c) {
        if (Build.VERSION.SDK_INT >= 26) {
            channels(c);
            NotificationChannel ch = ((NotificationManager) c.getSystemService(NOTIFICATION_SERVICE)).getNotificationChannel(CH_ALARM);
            return ch == null ? null : ch.getSound();
        }
        String u = prefs(c).getString("alarmSound", null);
        if (u == null) return RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        return u.isEmpty() ? null : Uri.parse(u);   // "" is silent
    }

    /** Android 7 only: the sound picked in the app (null: silent). */
    static void setSound(Context c, Uri u) {
        prefs(c).edit().putString("alarmSound", u == null ? "" : u.toString()).apply();
    }

    static String soundName(Context c) {
        Uri u = sound(c);
        if (u == null) return "Silent";
        try {
            Ringtone r = RingtoneManager.getRingtone(c, u);
            String t = r == null ? null : r.getTitle(c);
            if (t != null && !t.isEmpty()) return t;
        } catch (Exception ignored) { }   // e.g. a file the app may not read
        return "Custom sound";
    }

    // ---------- notifications ----------
    static void channels(Context c) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) c.getSystemService(NOTIFICATION_SERVICE);
        nm.deleteNotificationChannel(CH_ALARM_OLD);
        // The default notification sound and vibration (no setSound: the phone's own sound).
        NotificationChannel alarm = new NotificationChannel(CH_ALARM, "Alarms", NotificationManager.IMPORTANCE_HIGH);
        alarm.setDescription("A person moves in a marked area");
        alarm.enableVibration(true);
        alarm.enableLights(true);
        nm.createNotificationChannel(alarm);
        NotificationChannel watch = new NotificationChannel(CH_WATCH, "Waiting for alarms", NotificationManager.IMPORTANCE_MIN);
        watch.setDescription("Shown while the app waits for alarms");
        watch.setShowBadge(false);
        nm.createNotificationChannel(watch);
    }

    @SuppressWarnings("deprecation")
    private static Notification.Builder builder(Context c, String channel) {
        return Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(c, channel) : new Notification.Builder(c);
    }

    private static PendingIntent openApp(Context c) {
        Intent i = new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(c, 0, i, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private Notification watchNotification(String text) {
        return builder(this, CH_WATCH)
                .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
                .setContentTitle("Alarm notifications are on")
                .setContentText(text)
                .setOngoing(true)
                .setContentIntent(openApp(this))
                .build();
    }

    @SuppressWarnings("deprecation")
    static void showAlarm(Context c, int id, String title, String text, Bitmap picture) {
        channels(c);
        Notification.Builder b = builder(c, CH_ALARM)
                .setSmallIcon(android.R.drawable.ic_dialog_alert)
                .setContentTitle(title)
                .setContentText(text)
                .setAutoCancel(true)
                .setCategory(Notification.CATEGORY_EVENT)
                .setContentIntent(openApp(c));
        if (Build.VERSION.SDK_INT < 26) {   // Android 7: no channels
            b.setPriority(Notification.PRIORITY_HIGH)
                    .setDefaults(Notification.DEFAULT_VIBRATE | Notification.DEFAULT_LIGHTS);
            Uri s = sound(c);
            if (s != null) b.setSound(s);
        }
        if (picture != null) {
            b.setLargeIcon(picture);
            b.setStyle(new Notification.BigPictureStyle().bigPicture(picture).setSummaryText(text));
        }
        ((NotificationManager) c.getSystemService(NOTIFICATION_SERVICE)).notify(id, b.build());
    }

    static void showTest(Context c) {
        showAlarm(c, ID_TEST, "Alarm: test", "Alarm notifications work on this phone.", null);
    }

    // ---------- the service ----------
    @Override
    public void onCreate() {
        super.onCreate();
        prefs = prefs(this);
        trust = new Trust(prefs);
        channels(this);
        Notification n = watchNotification("Connecting …");
        if (Build.VERSION.SDK_INT >= 34) startForeground(ID_WATCH, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        else startForeground(ID_WATCH, n);
        watchNetwork();
        watchWake();
    }

    // The wake-up at the end of the off hours: a broadcast only this app can send and get.
    private void watchWake() {
        String action = getPackageName() + ".ALARM_WAKE";
        wakeReceiver = new android.content.BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent i) {
                woken = true;
                synchronized (netLock) { netLock.notifyAll(); }
            }
        };
        android.content.IntentFilter f = new android.content.IntentFilter(action);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(wakeReceiver, f, Context.RECEIVER_NOT_EXPORTED);
        else registerReceiver(wakeReceiver, f);
        wakeIntent = PendingIntent.getBroadcast(this, 1, new Intent(action).setPackage(getPackageName()),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /** Sleeps until `at` (wall clock) with no connection; an exact wake-up ends it. False: the service stops. */
    private boolean sleepUntil(long at) {
        android.app.AlarmManager am = (android.app.AlarmManager) getSystemService(ALARM_SERVICE);
        woken = false;
        if (Build.VERSION.SDK_INT >= 31 && !am.canScheduleExactAlarms()) am.setAndAllowWhileIdle(android.app.AlarmManager.RTC_WAKEUP, at, wakeIntent);
        else am.setExactAndAllowWhileIdle(android.app.AlarmManager.RTC_WAKEUP, at, wakeIntent);
        try {
            synchronized (netLock) {
                // The wait's own clock stops in deep sleep: the wake-up ends it; a network change does not.
                while (running && !woken && System.currentTimeMillis() < at) {
                    netLock.wait(Math.max(1000, Math.min(60_000, at - System.currentTimeMillis())));
                }
            }
        } catch (InterruptedException e) {
            return false;
        } finally {
            am.cancel(wakeIntent);
        }
        return running;
    }

    // The default network: wait while there is none; reconnect when it changes.
    private void watchNetwork() {
        ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
        networkUp = cm.getActiveNetwork() != null;
        netCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network n) {
                boolean changed = network != null && !network.equals(n);
                network = n;
                networkUp = true;
                if (changed) dropConnection();   // the old connection went over the old network
                synchronized (netLock) { netLock.notifyAll(); }
            }

            @Override
            public void onLost(Network n) {
                if (network != null && !network.equals(n)) return;
                network = null;
                networkUp = false;
                dropConnection();
            }
        };
        try { cm.registerDefaultNetworkCallback(netCallback); } catch (Exception e) { netCallback = null; networkUp = true; }
    }

    private void dropConnection() {
        HttpURLConnection c = current;
        if (c == null) return;
        dropped = true;
        new Thread(c::disconnect).start();   // not on the callback thread
    }

    /** Sleeps up to ms; a new network ends the sleep early. False: the service stops. */
    private boolean pause(long ms) {
        synchronized (netLock) {
            try { netLock.wait(ms); } catch (InterruptedException e) { return false; }
        }
        return running;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (!isOn(this)) { stopSelf(); return START_NOT_STICKY; }
        if (worker == null || !worker.isAlive()) {
            running = true;
            worker = new Thread(this::loop, "alarms");
            worker.start();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        if (netCallback != null) {
            try { ((ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE)).unregisterNetworkCallback(netCallback); } catch (Exception ignored) { }
        }
        synchronized (netLock) { netLock.notifyAll(); }
        if (wakeReceiver != null) {
            try { unregisterReceiver(wakeReceiver); } catch (Exception ignored) { }
            ((android.app.AlarmManager) getSystemService(ALARM_SERVICE)).cancel(wakeIntent);
        }
        HttpURLConnection c = current;
        if (c != null) c.disconnect();
        if (worker != null) worker.interrupt();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    private void status(String text) {
        prefs.edit().putString("alarmStatus", text).apply();
        if (running) ((NotificationManager) getSystemService(NOTIFICATION_SERVICE)).notify(ID_WATCH, watchNotification(text));
    }

    private void loop() {
        long backoff = 2000;
        boolean connected = false;
        while (running) {
            String key = prefs.getString("alarmKey", null);
            String origin = prefs.getString("server", null);
            if (key == null || origin == null) { stopSelf(); return; }
            if (!networkUp) {
                connected = false;
                status("Waiting for a network");
                if (!pause(MAX_BACKOFF_MS)) return;   // wakes when a network comes
                continue;
            }
            long seq = prefs.getLong("alarmSeq", -1);
            String boot = prefs.getString("alarmBoot", "");
            dropped = false;
            boolean metered = ((ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE)).isActiveNetworkMetered();
            int beat = metered ? BEAT_MOBILE_SEC : BEAT_WIFI_SEC;
            try {
                String url = origin + "/api/alarms?wait=" + WAIT_SEC + "&beat=" + beat + "&quiet=1"
                        + (seq >= 0 ? "&after=" + seq + "&boot=" + Uri.encode(boot) : "");
                HttpURLConnection c = trust.open(url);
                current = c;
                c.setReadTimeout(beat * 1000 + READ_SLACK_MS);
                c.setRequestProperty("Authorization", "Bearer " + key);
                int code;
                String body;
                try {
                    code = c.getResponseCode();
                    body = code == 200 ? new String(read(c.getInputStream(), 256 * 1024), "UTF-8") : "";
                } finally { c.disconnect(); current = null; }
                if (code == 401) { stopped(); return; }
                if (code != 200) throw new Exception("HTTP " + code);
                JSONObject r = new JSONObject(body);
                JSONArray list = r.optJSONArray("alarms");
                if (list != null && list.length() > 0) {
                    // Hold the CPU while the alarms are shown (picture download), at most 30 s.
                    PowerManager.WakeLock wl = ((PowerManager) getSystemService(POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "gundil:alarm");
                    wl.acquire(30_000);
                    try {
                        for (int i = 0; i < list.length(); i++) alarm(origin, key, list.getJSONObject(i));
                    } finally { if (wl.isHeld()) wl.release(); }
                }
                prefs.edit().putLong("alarmSeq", r.getLong("seq")).putString("alarmBoot", r.optString("boot", "")).apply();
                backoff = 2000;
                int quiet = r.optInt("quietSec", 0);
                if (quiet > 0) {
                    // No alarm rule in its hours: offline until a minute before the next one.
                    long at = System.currentTimeMillis() + quiet * 1000L;
                    connected = false;
                    status("Off until " + DateFormat.getTimeInstance(DateFormat.SHORT).format(new Date(at)) + ": no alarm rule in its hours");
                    if (!sleepUntil(at)) return;
                    continue;
                }
                if (!connected) status("Waiting for alarms (" + Uri.parse(origin).getHost() + ")");
                connected = true;
                backoff = 2000;
            } catch (Exception e) {
                if (!running) return;
                connected = false;
                if (!networkUp || dropped) continue;   // the network went or changed: no retry wait
                status("Cannot reach the portal: " + e.getMessage() + ". Trying again.");
                if (!pause(backoff)) return;
                backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
            }
        }
    }

    // The portal no longer knows this phone (turned off in the portal, password changed, account removed).
    private void stopped() {
        prefs.edit().remove("alarmKey").remove("alarmPhoneId").remove("alarmSeq").remove("alarmBoot").remove("alarmStatus").apply();
        Notification n = builder(this, CH_WATCH)
                .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
                .setContentTitle("Alarm notifications stopped")
                .setContentText("The portal turned them off for this phone. Turn them on again in the app.")
                .setAutoCancel(true)
                .setContentIntent(openApp(this))
                .build();
        ((NotificationManager) getSystemService(NOTIFICATION_SERVICE)).notify(ID_STOPPED, n);
        running = false;
        stopSelf();
    }

    private void alarm(String origin, String key, JSONObject a) {
        long seq = a.optLong("seq");
        int count = a.optInt("count", 1);
        String when = DateFormat.getTimeInstance(DateFormat.SHORT).format(parseTime(a.optString("at")));
        String title = "Alarm: " + a.optString("activity", "Person");
        String text = a.optString("camera", "") + ": " + count + (count == 1 ? " person" : " persons") + " at " + when;
        Bitmap picture = null;
        if (a.optBoolean("snapshot")) {
            try {
                HttpURLConnection c = trust.open(origin + "/api/alarms/" + seq + "/snapshot");
                c.setRequestProperty("Authorization", "Bearer " + key);
                try {
                    if (c.getResponseCode() == 200) {
                        byte[] jpg = read(c.getInputStream(), 3 * 1024 * 1024);
                        picture = BitmapFactory.decodeByteArray(jpg, 0, jpg.length);
                    }
                } finally { c.disconnect(); }
            } catch (Exception ignored) { }   // the alarm without its picture
        }
        showAlarm(this, 100 + (int) (seq % 100_000), title, text, picture);
    }

    private static Date parseTime(String iso) {
        try {
            java.text.SimpleDateFormat f = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", java.util.Locale.ROOT);
            f.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
            return f.parse(iso);
        } catch (Exception e) {
            return new Date();
        }
    }

    private static byte[] read(InputStream in, int max) throws Exception {
        try (InputStream s = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = s.read(buf)) > 0) {
                if (out.size() + n > max) throw new Exception("answer too large");
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }
}
