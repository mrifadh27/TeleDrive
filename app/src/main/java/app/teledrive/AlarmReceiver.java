package app.teledrive;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Daily alarm; also sets the alarm again after a restart, update or clock change. */
public class AlarmReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        Schedule.apply(context);
        if (!Schedule.ACTION.equals(intent.getAction())) return;
        if (!Schedule.networkAllowed(context) || !BackupService.tryStart(context, true)) {
            Schedule.whenConnected(context);
        }
    }
}
