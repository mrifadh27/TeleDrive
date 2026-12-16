package app.teledrive;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Map;

/** Writes restored files into DCIM/TeleDrive piece by piece. Never touches an existing file. */
final class Restore {
    private static final class Target {
        OutputStream out;
        Uri uri;       // Android 10+
        File part;     // Android 9 and older
        File file;
        String mime;
        MessageDigest digest;
    }

    private final Context app;
    private final Map<String, Target> open = new HashMap<String, Target>();
    private int counter;

    Restore(Context app) {
        this.app = app;
    }

    /** Returns a token, or "!" followed by the problem. */
    synchronized String begin(String name, String mime) {
        try {
            name = name.replaceAll("[\\\\/:*?\"<>|]", "_");
            Target t = new Target();
            t.mime = mime;
            t.digest = MessageDigest.getInstance("SHA-256");
            if (Build.VERSION.SDK_INT >= 29) {
                Uri collection = mime.startsWith("video/") ? MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                        : MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
                ContentValues v = new ContentValues();
                v.put("_display_name", freeName(collection, name));
                v.put("mime_type", mime);
                v.put("relative_path", "DCIM/TeleDrive/");
                v.put("is_pending", 1); // hidden from the gallery until complete
                t.uri = app.getContentResolver().insert(collection, v);
                if (t.uri == null) throw new IOException("Android refused to create the file");
                try {
                    t.out = app.getContentResolver().openOutputStream(t.uri);
                    if (t.out == null) throw new IOException("Could not open the new file");
                } catch (IOException e) {
                    app.getContentResolver().delete(t.uri, null, null);
                    throw e;
                }
            } else {
                File folder = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DCIM), "TeleDrive");
                if (!folder.isDirectory() && !folder.mkdirs()) throw new IOException("Could not create DCIM/TeleDrive");
                t.file = new File(folder, name);
                for (int i = 1; t.file.exists(); i++) t.file = new File(folder, numbered(name, i));
                t.part = new File(folder, t.file.getName() + ".part");
                t.out = new FileOutputStream(t.part);
            }
            String token = "r" + (++counter);
            open.put(token, t);
            return token;
        } catch (Exception e) {
            return "!" + e.getMessage();
        }
    }

    synchronized boolean write(String token, String base64) {
        Target t = open.get(token);
        if (t == null) return false;
        try {
            byte[] data = Base64.decode(base64, Base64.DEFAULT);
            t.out.write(data);
            t.digest.update(data);
            return true;
        } catch (IOException e) {
            return false;
        }
    }

    /** Keeps or removes the file. Returns {"ref", "hash"} as JSON, "" when removed, or "!" + problem. */
    synchronized String end(String token, boolean keep) {
        Target t = open.remove(token);
        if (t == null) return "";
        try {
            t.out.close();
            if (!keep) {
                remove(t);
                return "";
            }
            String ref;
            if (t.uri != null) {
                ContentValues v = new ContentValues();
                v.put("is_pending", 0);
                app.getContentResolver().update(t.uri, v, null, null);
                ref = t.uri.toString();
            } else {
                if (t.file.exists() || !t.part.renameTo(t.file)) throw new IOException("Could not save the file");
                MediaScannerConnection.scanFile(app, new String[]{t.file.getPath()}, new String[]{t.mime}, null);
                ref = t.file.getPath();
            }
            StringBuilder hash = new StringBuilder();
            for (byte b : t.digest.digest()) hash.append(String.format("%02x", b & 0xff));
            return new JSONObject().put("ref", ref).put("hash", hash.toString()).toString();
        } catch (Exception e) {
            remove(t);
            return "!" + e.getMessage();
        }
    }

    boolean exists(String ref) {
        if (!ref.startsWith("content://")) return new File(ref).exists();
        try {
            Cursor c = app.getContentResolver().query(Uri.parse(ref), new String[]{"_id"}, null, null, null);
            if (c == null) return false;
            try {
                return c.moveToFirst();
            } finally {
                c.close();
            }
        } catch (Exception e) {
            return false;
        }
    }

    private void remove(Target t) {
        try {
            if (t.uri != null) app.getContentResolver().delete(t.uri, null, null);
            else t.part.delete();
        } catch (Exception ignored) {
            // Android removes unfinished files by itself after a few days.
        }
    }

    private String freeName(Uri collection, String name) {
        String candidate = name;
        for (int i = 1; i < 1000; i++) {
            Cursor c = app.getContentResolver().query(collection, new String[]{"_id"},
                    "_display_name=? AND relative_path=?", new String[]{candidate, "DCIM/TeleDrive/"}, null);
            if (c == null) return candidate;
            try {
                if (!c.moveToFirst()) return candidate;
            } finally {
                c.close();
            }
            candidate = numbered(name, i);
        }
        return candidate;
    }

    private static String numbered(String name, int i) {
        int dot = name.lastIndexOf('.');
        return dot > 0 ? name.substring(0, dot) + " (" + i + ")" + name.substring(dot) : name + " (" + i + ")";
    }
}
