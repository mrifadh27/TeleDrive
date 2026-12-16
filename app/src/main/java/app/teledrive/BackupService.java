package app.teledrive;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;

/** Foreground service: keeps Android from killing the app while a backup runs. */
public class BackupService extends Service {
    private static final int ID = 1;
    private static final String CHANNEL = "backup";
    private static boolean active;

    private static final String AUTO = "auto";

    static boolean tryStart(Context c) {
        return tryStart(c, false);
    }

    static boolean tryStart(Context c, boolean auto) {
        try {
            Intent i = new Intent(c, BackupService.class).putExtra(AUTO, auto);
            if (Build.VERSION.SDK_INT >= 26) {
                Context.class.getMethod("startForegroundService", Intent.class).invoke(c, i);
            } else {
                c.startService(i);
            }
            return true;
        } catch (Exception e) {
            // Android 12+ refuses this from the background without the battery exemption.
            return false;
        }
    }

    static void stop(Context c) {
        // A service that has not started yet stops itself in onStartCommand. Stopping it
        // earlier would crash on Android 8+.
        if (active) c.stopService(new Intent(c, BackupService.class));
    }

    static void update(Context c) {
        if (!active) return;
        ((NotificationManager) c.getSystemService(NOTIFICATION_SERVICE)).notify(ID, build(c));
    }

    @SuppressWarnings("deprecation")
    private static Notification build(Context c) {
        Engine engine = Engine.get(c);
        Notification.Builder b = new Notification.Builder(c)
                .setSmallIcon(android.R.drawable.stat_sys_upload)
                .setContentTitle("TeleDrive")
                .setContentText(engine.statusText)
                .setOnlyAlertOnce(true)
                .setOngoing(true)
                .setContentIntent(PendingIntent.getActivity(c, 0, new Intent(c, MainActivity.class),
                        0x04000000 /* FLAG_IMMUTABLE */));
        if (engine.statusPercent >= 0) b.setProgress(100, engine.statusPercent, false);
        if (Build.VERSION.SDK_INT >= 26) useChannel(b, CHANNEL);
        return b.build();
    }

    /** "25 uploaded, 1 failed" after an automatic backup. */
    @SuppressWarnings("deprecation")
    static void showResult(Context c, String text) {
        NotificationManager manager = (NotificationManager) c.getSystemService(NOTIFICATION_SERVICE);
        Notification.Builder b = new Notification.Builder(c)
                .setSmallIcon(android.R.drawable.stat_sys_upload_done)
                .setContentTitle("TeleDrive backup")
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setAutoCancel(true)
                .setContentIntent(PendingIntent.getActivity(c, 0, new Intent(c, MainActivity.class),
                        0x04000000 /* FLAG_IMMUTABLE */));
        if (Build.VERSION.SDK_INT >= 26) {
            createChannel(c, "result", "Backup results", 3 /* IMPORTANCE_DEFAULT */);
            useChannel(b, "result");
        }
        manager.notify(2, b.build());
    }

    private static void useChannel(Notification.Builder b, String id) {
        try {
            Notification.Builder.class.getMethod("setChannelId", String.class).invoke(b, id);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private static void createChannel(Context c, String id, String name, int importance) {
        try {
            Class<?> type = Class.forName("android.app.NotificationChannel");
            Object channel = type.getConstructor(String.class, CharSequence.class, int.class)
                    .newInstance(id, name, importance);
            NotificationManager.class.getMethod("createNotificationChannel", type)
                    .invoke(c.getSystemService(NOTIFICATION_SERVICE), channel);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (Build.VERSION.SDK_INT >= 26) createChannel(this, CHANNEL, "Backup progress", 2 /* IMPORTANCE_LOW */);
        startForeground(ID, build(this));
        active = true;
        Engine engine = Engine.get(this);
        if (intent != null && intent.getBooleanExtra(AUTO, false)) {
            engine.wake();
            engine.runAuto(null);
        } else if (!engine.running) {
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        active = false;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
