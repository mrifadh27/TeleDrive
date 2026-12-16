package app.teledrive;

import android.app.job.JobParameters;
import android.app.job.JobService;

/** The daily automatic backup. */
public class AutoJob extends JobService {
    @Override
    public boolean onStartJob(final JobParameters params) {
        Engine.get(this).runAuto(new Runnable() {
            public void run() {
                jobFinished(params, false);
            }
        });
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        // Android's job time limit. With the foreground service running the backup carries on;
        // otherwise stop cleanly and continue on the next run.
        if (!getSystemService(android.os.PowerManager.class).isIgnoringBatteryOptimizations(getPackageName())) {
            Engine.get(this).stop();
        }
        return true;
    }
}
