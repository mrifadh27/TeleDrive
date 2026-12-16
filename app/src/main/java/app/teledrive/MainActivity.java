package app.teledrive;

import android.app.Activity;
import android.content.res.Configuration;
import android.os.Bundle;
import android.view.ViewGroup;
import android.widget.FrameLayout;

public class MainActivity extends Activity {
    private Engine engine;
    private FrameLayout root;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        engine = Engine.get(this);
        engine.attach(this);
        root = new FrameLayout(this);
        root.setFitsSystemWindows(true);
        ViewGroup parent = (ViewGroup) engine.web.getParent();
        if (parent != null) parent.removeView(engine.web);
        root.addView(engine.web);
        setContentView(root);
        applyTheme();
    }

    /** Colours around the page: status bar, navigation bar and the space behind them. */
    void applyTheme() {
        Theme.apply(this, root);
        engine.web.setBackgroundColor(Theme.background(this));
    }

    @Override
    public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        applyTheme();
        engine.js("window.TD && TD.themeChanged()");
    }

    @Override
    protected void onResume() {
        super.onResume();
        engine.js("window.TD && TD.resume()");
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        engine.js("window.TD && TD.resume()");
    }

    @Override
    protected void onDestroy() {
        // Keep the WebView alive so a running backup continues.
        root.removeView(engine.web);
        engine.detach(this);
        super.onDestroy();
    }
}
