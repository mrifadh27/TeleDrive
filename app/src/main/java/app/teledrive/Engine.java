package app.teledrive;

import android.content.ContentUris;
import android.app.TimePickerDialog;
import android.content.Context;
import android.content.Intent;
import android.content.MutableContextWrapper;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.media.MediaMetadataRetriever;
import android.widget.TimePicker;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.os.PowerManager;
import android.provider.MediaStore;
import android.provider.Settings;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Locale;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** One hidden-or-visible WebView that runs the backup, shared by the screen and the daily job. */
final class Engine {
    static final String ORIGIN = "https://app.teledrive.invalid";

    private static Engine instance;

    static synchronized Engine get(Context c) {
        if (instance == null) instance = new Engine(c.getApplicationContext());
        return instance;
    }

    private final Context app;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final SharedPreferences prefs;
    private final MutableContextWrapper webContext;
    private final PowerManager.WakeLock wakeLock;
    final WebView web;
    private final Restore restore;

    private boolean pageReady;
    private boolean autoPending;
    volatile boolean running;
    private volatile int readGeneration;
    volatile String statusText = "Starting backup";
    volatile int statusPercent = -1;
    MainActivity activity;
    private final List<Runnable> whenDone = new ArrayList<Runnable>();

    private Engine(Context context) {
        app = context;
        restore = new Restore(app);
        prefs = app.getSharedPreferences("teledrive", Context.MODE_PRIVATE);
        PowerManager pm = (PowerManager) app.getSystemService(Context.POWER_SERVICE);
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "teledrive:backup");
        wakeLock.setReferenceCounted(false);

        webContext = new MutableContextWrapper(app);
        web = new WebView(webContext);
        web.getSettings().setJavaScriptEnabled(true); web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.addJavascriptInterface(new Bridge(), "Android");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (!"app.teledrive.invalid".equals(uri.getHost())) return null;
                return serve(uri);
            }

            // API 24 method: overrides at run time, though the build jar is older.
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !"app.teledrive.invalid".equals(request.getUrl().getHost());
            }
        });
        web.loadUrl(ORIGIN + "/index.html");
    }

    void attach(MainActivity a) {
        activity = a;
        webContext.setBaseContext(a);
    }

    void detach(MainActivity a) {
        if (activity == a) {
            activity = null;
            webContext.setBaseContext(app);
        }
    }

    /** Starts the daily backup; {@code done} runs on the main thread when it ends. */
    void runAuto(Runnable done) {
        if (done != null) whenDone.add(done);
        // The page decides what to do if something is already running.
        if (pageReady) js("window.TD && TD.run('auto')");
        else autoPending = true;
    }

    void stop() {
        js("window.TD && TD.stop()");
    }

    void js(final String code) {
        main.post(new Runnable() {
            public void run() {
                web.evaluateJavascript(code, null);
            }
        });
    }

    // ---- files served to the page ----

    private WebResourceResponse serve(Uri uri) {
        try {
            List<String> p = uri.getPathSegments();
            String first = p.isEmpty() ? "" : p.get(0);
            if (first.equals("index.html")) return ok("text/html", app.getAssets().open("index.html"));
            if (first.equals("app.js")) return ok("application/javascript", app.getAssets().open("app.js"));
            if (first.equals("logo.png")) return ok("image/png", app.getAssets().open("logo.png"));
            if (first.equals("list")) return ok("application/json", text(listMedia()));
            if (first.equals("hash") && p.size() == 3) return ok("text/plain", text(hash(media(p.get(1), p.get(2)))));
            if (first.equals("meta") && p.size() == 3) {
                return ok("application/json", text(videoInfo(media(p.get(1), p.get(2)))));
            }
            if (first.equals("thumb") && p.size() == 3) {
                return ok("image/jpeg", new ByteArrayInputStream(thumbnail(p.get(1), Long.parseLong(p.get(2)))));
            }
            if (first.equals("chunk") && p.size() == 3) {
                long off = Long.parseLong(uri.getQueryParameter("off"));
                int len = Integer.parseInt(uri.getQueryParameter("len"));
                if (off < 0 || len <= 0 || len > 1 << 20) throw new IOException("Bad range");
                return ok("application/octet-stream", new ByteArrayInputStream(read(media(p.get(1), p.get(2)), off, len)));
            }
            return fail(404, "Not found");
        } catch (Exception e) {
            return fail(500, String.valueOf(e.getMessage()));
        }
    }

    private static InputStream text(String s) throws IOException {
        return new ByteArrayInputStream(s.getBytes("UTF-8"));
    }

    private static WebResourceResponse ok(String type, InputStream body) {
        Map<String, String> headers = new HashMap<String, String>();
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse(type, "UTF-8", 200, "OK", headers, body);
    }

    private static WebResourceResponse fail(int code, String message) {
        WebResourceResponse r = ok("text/plain", new ByteArrayInputStream(message.getBytes()));
        r.setStatusCodeAndReasonPhrase(code, "Error");
        return r;
    }

    private static Uri collection(String kind) {
        return kind.equals("v") ? MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                : MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
    }

    private static Uri media(String kind, String id) {
        return ContentUris.withAppendedId(collection(kind), Long.parseLong(id));
    }

    private String listMedia() throws JSONException, IOException {
        JSONArray out = new JSONArray();
        List<String> wanted = new ArrayList<String>(Arrays.asList(
                "_id", "_display_name", "_size", "date_added", "date_modified", "mime_type",
                "bucket_id", "bucket_display_name"));
        if (Build.VERSION.SDK_INT >= 29) wanted.add("relative_path");
        String[] columns = wanted.toArray(new String[0]);
        for (String kind : new String[]{"i", "v"}) {
            Cursor c = app.getContentResolver().query(collection(kind), columns, null, null, null);
            if (c == null) throw new IOException("Could not read the gallery");
            try {
                while (c.moveToNext()) {
                    JSONObject o = new JSONObject();
                    o.put("kind", kind);
                    o.put("id", c.getLong(0));
                    String name = c.getString(1);
                    o.put("name", name != null ? name : (kind.equals("v") ? "video-" : "photo-") + c.getLong(0));
                    o.put("size", c.getLong(2));
                    o.put("added", c.getLong(3));
                    o.put("modified", c.getLong(4));
                    o.put("mime", c.getString(5));
                    o.put("folder", String.valueOf(c.getString(6)));
                    o.put("folderName", c.getString(7) != null ? c.getString(7) : "Phone storage");
                    o.put("path", columns.length > 8 && c.getString(8) != null ? c.getString(8) : "");
                    out.put(o);
                }
            } finally {
                c.close();
            }
        }
        return out.toString();
    }

    /** Size and length of a video, as it is shown (after rotation). */
    private String videoInfo(Uri uri) throws Exception {
        MediaMetadataRetriever r = new MediaMetadataRetriever();
        try {
            r.setDataSource(app, uri);
            int w = number(r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH));
            int h = number(r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT));
            int turn = number(r.extractMetadata(24 /* METADATA_KEY_VIDEO_ROTATION */));
            JSONObject o = new JSONObject();
            o.put("w", turn == 90 || turn == 270 ? h : w);
            o.put("h", turn == 90 || turn == 270 ? w : h);
            o.put("duration", number(r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)) / 1000);
            return o.toString();
        } finally {
            r.release();
        }
    }

    private static int number(String s) {
        return s == null ? 0 : Integer.parseInt(s);
    }

    /** Small JPEG preview (at most 320 px), so backups are recognisable in Telegram. */
    @SuppressWarnings("deprecation")
    private byte[] thumbnail(String kind, long id) throws IOException {
        Bitmap b = kind.equals("v")
                ? MediaStore.Video.Thumbnails.getThumbnail(app.getContentResolver(), id,
                        MediaStore.Video.Thumbnails.MINI_KIND, null)
                : MediaStore.Images.Thumbnails.getThumbnail(app.getContentResolver(), id,
                        MediaStore.Images.Thumbnails.MINI_KIND, null);
        if (b == null) throw new IOException("No preview");
        float scale = Math.min(1f, 320f / Math.max(b.getWidth(), b.getHeight()));
        Bitmap small = Bitmap.createScaledBitmap(b, Math.max(1, Math.round(b.getWidth() * scale)),
                Math.max(1, Math.round(b.getHeight() * scale)), true);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        small.compress(Bitmap.CompressFormat.JPEG, 75, out);
        return out.toByteArray();
    }

    private ParcelFileDescriptor open(Uri uri) throws IOException {
        // Android 10+ hides photo location unless the original is requested.
        if (Build.VERSION.SDK_INT >= 29) {
            try {
                Uri original = uri.buildUpon().appendQueryParameter("requireOriginal", "1").build();
                ParcelFileDescriptor f = app.getContentResolver().openFileDescriptor(original, "r");
                if (f != null) return f;
            } catch (Exception ignored) {
                // Location permission not granted: fall back to the normal copy.
            }
        }
        ParcelFileDescriptor f = app.getContentResolver().openFileDescriptor(uri, "r");
        if (f == null) throw new IOException("File is not available");
        return f;
    }

    private String hash(Uri uri) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        ParcelFileDescriptor f = open(uri);
        InputStream in = new ParcelFileDescriptor.AutoCloseInputStream(f);
        try {
            byte[] buffer = new byte[1 << 16];
            int n;
            int generation = readGeneration;
            while ((n = in.read(buffer)) != -1) {
                if (generation != readGeneration) throw new IOException("Stopped");
                digest.update(buffer, 0, n);
            }
        } finally {
            in.close();
        }
        StringBuilder s = new StringBuilder();
        for (byte b : digest.digest()) s.append(String.format("%02x", b & 0xff));
        return s.toString();
    }

    private byte[] read(Uri uri, long offset, int length) throws IOException {
        ParcelFileDescriptor f = open(uri);
        InputStream in = new ParcelFileDescriptor.AutoCloseInputStream(f);
        try {
            FileChannel channel = ((FileInputStream) in).getChannel();
            ByteBuffer buffer = ByteBuffer.allocate(length);
            while (buffer.hasRemaining()) {
                if (channel.read(buffer, offset + buffer.position()) < 0) break;
            }
            byte[] out = new byte[buffer.position()];
            System.arraycopy(buffer.array(), 0, out, 0, out.length);
            return out;
        } finally {
            in.close();
        }
    }

    // ---- permissions, network, schedule ----

    static String[] wantedPermissions() {
        if (Build.VERSION.SDK_INT >= 33) {
            return new String[]{"android.permission.READ_MEDIA_IMAGES", "android.permission.READ_MEDIA_VIDEO",
                    "android.permission.ACCESS_MEDIA_LOCATION", "android.permission.POST_NOTIFICATIONS"};
        }
        if (Build.VERSION.SDK_INT >= 29) {
            return new String[]{"android.permission.READ_EXTERNAL_STORAGE", "android.permission.ACCESS_MEDIA_LOCATION"};
        }
        return new String[]{"android.permission.READ_EXTERNAL_STORAGE", "android.permission.WRITE_EXTERNAL_STORAGE"};
    }

    private boolean granted(String permission) {
        return app.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean canReadMedia() {
        if (Build.VERSION.SDK_INT >= 33) {
            return granted("android.permission.READ_MEDIA_IMAGES") && granted("android.permission.READ_MEDIA_VIDEO");
        }
        return granted("android.permission.READ_EXTERNAL_STORAGE");
    }

    /** Keeps the phone awake until the page reports that the run is over. */
    void wake() {
        wakeLock.acquire(6L * 60 * 60 * 1000);
    }

    // ---- functions the page can call ----

    private final class Bridge {
        @JavascriptInterface
        public String read(String name) {
            File file = new File(app.getFilesDir(), safe(name));
            if (!file.exists()) return "";
            try {
                InputStream in = new FileInputStream(file);
                try {
                    ByteArrayOutputStream out = new ByteArrayOutputStream();
                    byte[] buffer = new byte[8192];
                    int n;
                    while ((n = in.read(buffer)) != -1) out.write(buffer, 0, n);
                    return out.toString("UTF-8");
                } finally {
                    in.close();
                }
            } catch (IOException e) {
                return "";
            }
        }

        @JavascriptInterface
        public void write(String name, String data) {
            // Write to a temporary file first so a crash never leaves half a file.
            File file = new File(app.getFilesDir(), safe(name));
            File temp = new File(app.getFilesDir(), safe(name) + ".tmp");
            try {
                FileOutputStream out = new FileOutputStream(temp);
                try {
                    out.write(data.getBytes("UTF-8"));
                    out.getFD().sync();
                } finally {
                    out.close();
                }
                if (!temp.renameTo(file)) throw new IOException("rename failed");
            } catch (IOException e) {
                throw new RuntimeException(e);
            }
        }

        private String safe(String name) {
            return name.replaceAll("[^A-Za-z0-9_-]", "");
        }

        @JavascriptInterface
        public boolean hasPermission() {
            return canReadMedia();
        }

        @JavascriptInterface
        public boolean canUpload() {
            return Schedule.networkAllowed(app);
        }

        @JavascriptInterface
        public void cancelReads() {
            readGeneration++;
        }

        @JavascriptInterface
        public boolean systemDark() {
            return Theme.systemDark(app);
        }

        @JavascriptInterface
        public void setTheme(String theme) {
            prefs.edit().putString("theme", theme).apply();
            main.post(new Runnable() {
                public void run() {
                    if (activity != null) activity.applyTheme();
                }
            });
        }

        @JavascriptInterface
        public boolean canWrite() {
            // Android 10+ lets an app add its own files without a permission.
            return canReadMedia() && (Build.VERSION.SDK_INT >= 29 || granted("android.permission.WRITE_EXTERNAL_STORAGE"));
        }

        @JavascriptInterface
        public String restoreBegin(String name, String mime) {
            return restore.begin(name, mime);
        }

        @JavascriptInterface
        public boolean restoreWrite(String token, String base64) {
            return restore.write(token, base64);
        }

        @JavascriptInterface
        public String restoreEnd(String token, boolean keep) {
            return restore.end(token, keep);
        }

        @JavascriptInterface
        public boolean exists(String ref) {
            return restore.exists(ref);
        }

        @JavascriptInterface
        public void showResult(String text) {
            BackupService.showResult(app, text);
        }

        @JavascriptInterface
        public void retryWhenConnected() {
            // Posted so that it happens after the job of this run has been closed.
            main.post(new Runnable() {
                public void run() {
                    Schedule.whenConnected(app);
                }
            });
        }

        @JavascriptInterface
        public void cancelWaiting() {
            Schedule.cancelWaiting(app);
        }

        @JavascriptInterface
        public void requestPermission() {
            main.post(new Runnable() {
                public void run() {
                    if (activity != null) activity.requestPermissions(wantedPermissions(), 1);
                }
            });
        }

        @JavascriptInterface
        public boolean batteryExempt() {
            PowerManager pm = (PowerManager) app.getSystemService(Context.POWER_SERVICE);
            return pm.isIgnoringBatteryOptimizations(app.getPackageName());
        }

        @JavascriptInterface
        public void requestBatteryExempt() {
            open(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:" + app.getPackageName())));
        }

        @JavascriptInterface
        public void openApiPage() {
            open(new Intent(Intent.ACTION_VIEW, Uri.parse("https://my.telegram.org")));
        }

        private void open(final Intent intent) {
            main.post(new Runnable() {
                public void run() {
                    if (activity == null) return;
                    try {
                        activity.startActivity(intent);
                    } catch (Exception ignored) {
                        // No app can handle it on this phone.
                    }
                }
            });
        }

        @JavascriptInterface
        public void schedule(boolean auto, boolean wifi, int hour, int minute) {
            Schedule.save(app, auto, wifi, hour, minute);
        }

        @JavascriptInterface
        public void pickTime(final int hour, final int minute) {
            main.post(new Runnable() {
                public void run() {
                    if (activity == null) return;
                    new TimePickerDialog(activity, Theme.isDark(activity)
                            ? android.R.style.Theme_DeviceDefault_Dialog_Alert
                            : android.R.style.Theme_DeviceDefault_Light_Dialog_Alert,
                            new TimePickerDialog.OnTimeSetListener() {
                        public void onTimeSet(TimePicker view, int h, int m) {
                            js(String.format(Locale.US, "TD.timePicked('%02d:%02d')", h, m));
                        }
                    }, hour, minute, false).show();
                }
            });
        }

        @JavascriptInterface
        public void ready() {
            main.post(new Runnable() {
                public void run() {
                    pageReady = true;
                    if (autoPending) {
                        autoPending = false;
                        web.evaluateJavascript("TD.run('auto')", null);
                    }
                }
            });
        }

        @JavascriptInterface
        public void setRunning(boolean value) {
            running = value;
            if (!value) return;
            wake();
            main.post(new Runnable() {
                public void run() {
                    BackupService.tryStart(app);
                }
            });
        }

        @JavascriptInterface
        public void notify(String text, int percent) {
            statusText = text;
            statusPercent = percent;
            if (running) BackupService.update(app);
        }

        @JavascriptInterface
        public void done() {
            running = false;
            if (wakeLock.isHeld()) wakeLock.release();
            main.post(new Runnable() {
                public void run() {
                    BackupService.stop(app);
                    List<Runnable> callbacks = new ArrayList<Runnable>(whenDone);
                    whenDone.clear();
                    for (Runnable r : callbacks) r.run();
                }
            });
        }
    }
}
