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
import android.media.AudioAttributes;
import android.media.RingtoneManager;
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
 * (GET /api/alarms, a long poll of up to 25 s) with this phone's own key, and
 * shows each alarm as a notification with the alarm sound and the picture.
 * The page turns it on and off (MainActivity.Bridge); it starts again after a
 * phone restart and after an app update (BootReceiver).
 *
 * Preferences ("gundil"): alarmKey, alarmPhoneId, alarmSeq, alarmBoot, alarmStatus.
 */
public class AlarmService extends Service {
    static final String CH_ALARM = "alarm";
    static final String CH_WATCH = "alarm-watch";
    private static final int ID_WATCH = 1;
    private static final int ID_STOPPED = 2;
    private static final int ID_TEST = 3;
    private static final long MAX_BACKOFF_MS = 60_000;

    private volatile boolean running;
    private Thread worker;
    private volatile HttpURLConnection current;
    private SharedPreferences prefs;
    private Trust trust;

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
            if (Build.VERSION.SDK_INT >= 23) {
                PowerManager pm = (PowerManager) c.getSystemService(POWER_SERVICE);
                o.put("battery", pm.isIgnoringBatteryOptimizations(c.getPackageName()));
            }
        } catch (Exception ignored) { }
        return o;
    }

    private static SharedPreferences prefs(Context c) { return c.getSharedPreferences("gundil", MODE_PRIVATE); }

    // ---------- notifications ----------
    static void channels(Context c) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) c.getSystemService(NOTIFICATION_SERVICE);
        NotificationChannel alarm = new NotificationChannel(CH_ALARM, "Alarms", NotificationManager.IMPORTANCE_HIGH);
        alarm.setDescription("A person moves in a marked area");
        alarm.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM),
                new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
        alarm.enableVibration(true);
        alarm.setVibrationPattern(new long[]{0, 600, 300, 600, 300, 600});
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
                .setCategory(Notification.CATEGORY_ALARM)
                .setContentIntent(openApp(c));
        if (Build.VERSION.SDK_INT < 26) {   // Android 7: no channels
            b.setPriority(Notification.PRIORITY_HIGH)
                    .setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM), android.media.AudioManager.STREAM_ALARM)
                    .setVibrate(new long[]{0, 600, 300, 600, 300, 600});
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
            long seq = prefs.getLong("alarmSeq", -1);
            String boot = prefs.getString("alarmBoot", "");
            try {
                String url = origin + "/api/alarms" + (seq >= 0 ? "?after=" + seq + "&boot=" + Uri.encode(boot) : "");
                HttpURLConnection c = trust.open(url);
                current = c;
                c.setReadTimeout(45_000);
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
                for (int i = 0; list != null && i < list.length(); i++) alarm(origin, key, list.getJSONObject(i));
                prefs.edit().putLong("alarmSeq", r.getLong("seq")).putString("alarmBoot", r.optString("boot", "")).apply();
                if (!connected) status("Waiting for alarms (" + Uri.parse(origin).getHost() + ")");
                connected = true;
                backoff = 2000;
            } catch (Exception e) {
                if (!running) return;
                connected = false;
                status("Cannot reach the portal: " + e.getMessage() + ". Trying again.");
                try { Thread.sleep(backoff); } catch (InterruptedException ie) { return; }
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
