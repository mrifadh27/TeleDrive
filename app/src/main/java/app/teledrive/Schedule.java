package app.teledrive;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;

import java.util.Calendar;

/** The daily backup time, set with an Android alarm. */
final class Schedule {
    static final String ACTION = "app.teledrive.DAILY";
    private static final int OLD_JOB_ID = 1001; // used by version 1.0
    private static final int WAIT_JOB_ID = 1002;

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences("teledrive", Context.MODE_PRIVATE);
    }

    static void save(Context c, boolean auto, boolean wifiOnly, int hour, int minute) {
        prefs(c).edit().putBoolean("auto", auto).putBoolean("wifiOnly", wifiOnly)
                .putInt("hour", hour).putInt("minute", minute).apply();
        apply(c);
    }

    /** Sets (or removes) the alarm for the next run from the saved settings. */
    static void apply(Context c) {
        SharedPreferences p = prefs(c);
        AlarmManager alarms = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        JobScheduler jobs = (JobScheduler) c.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        PendingIntent intent = PendingIntent.getBroadcast(c, 0,
                new Intent(c, AlarmReceiver.class).setAction(ACTION),
                PendingIntent.FLAG_UPDATE_CURRENT | 0x04000000 /* FLAG_IMMUTABLE */);
        jobs.cancel(OLD_JOB_ID);
        if (!p.getBoolean("auto", false)) {
            alarms.cancel(intent);
            jobs.cancel(WAIT_JOB_ID);
            return;
        }
        Calendar next = Calendar.getInstance();
        next.set(Calendar.HOUR_OF_DAY, p.getInt("hour", 2));
        next.set(Calendar.MINUTE, p.getInt("minute", 0));
        next.set(Calendar.SECOND, 0);
        next.set(Calendar.MILLISECOND, 0);
        if (next.getTimeInMillis() <= System.currentTimeMillis()) next.add(Calendar.DAY_OF_MONTH, 1);
        try {
            alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next.getTimeInMillis(), intent);
        } catch (SecurityException e) {
            // Exact alarms switched off for this app: Android may run it a little late.
            alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next.getTimeInMillis(), intent);
        }
    }

    /** Runs the backup as soon as an allowed network is there. */
    static void whenConnected(Context c) {
        boolean wifiOnly = prefs(c).getBoolean("wifiOnly", true);
        JobScheduler jobs = (JobScheduler) c.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        jobs.schedule(new JobInfo.Builder(WAIT_JOB_ID, new ComponentName(c, AutoJob.class))
                .setRequiredNetworkType(wifiOnly ? JobInfo.NETWORK_TYPE_UNMETERED : JobInfo.NETWORK_TYPE_ANY)
                .build());
    }

    static void cancelWaiting(Context c) {
        ((JobScheduler) c.getSystemService(Context.JOB_SCHEDULER_SERVICE)).cancel(WAIT_JOB_ID);
    }

    static boolean networkAllowed(Context c) {
        ConnectivityManager cm = (ConnectivityManager) c.getSystemService(Context.CONNECTIVITY_SERVICE);
        Network network = cm.getActiveNetwork();
        if (network == null) return false;
        NetworkCapabilities caps = cm.getNetworkCapabilities(network);
        if (caps == null || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) return false;
        return !prefs(c).getBoolean("wifiOnly", true)
                || caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED);
    }
}
