package app.teledrive;

import android.app.Activity;
import android.content.Context;
import android.content.res.Configuration;
import android.os.Build;
import android.view.View;

/** Light or dark, as chosen in the app ("system" follows the phone). */
final class Theme {
    static boolean systemDark(Context c) {
        return (c.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
    }

    static boolean isDark(Context c) {
        String theme = c.getSharedPreferences("teledrive", Context.MODE_PRIVATE).getString("theme", "system");
        return theme.equals("dark") || (theme.equals("system") && systemDark(c));
    }

    static int background(Context c) {
        return isDark(c) ? 0xFF0F1720 : 0xFFF3F6FA;
    }

    static void apply(Activity a, View root) {
        boolean dark = isDark(a);
        int color = background(a);
        root.setBackgroundColor(color);
        a.getWindow().setStatusBarColor(color);
        int flags = a.getWindow().getDecorView().getSystemUiVisibility();
        int darkIcons = 0x2000; // SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
        if (Build.VERSION.SDK_INT >= 26) {
            a.getWindow().setNavigationBarColor(color);
            darkIcons |= 0x10; // SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        }
        a.getWindow().getDecorView().setSystemUiVisibility(dark ? flags & ~darkIcons : flags | darkIcons);
    }
}
