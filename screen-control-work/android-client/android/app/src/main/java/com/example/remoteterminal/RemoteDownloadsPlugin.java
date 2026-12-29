package com.example.remoteterminal;

import android.content.ContentValues;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.Base64;

/** Saves a Base64 file supplied by the web app into Download/RemoteTerminal. */
@CapacitorPlugin(name = "RemoteDownloads")
public class RemoteDownloadsPlugin extends Plugin {
    @PluginMethod
    public void saveBase64(PluginCall call) {
        String filename = call.getString("filename");
        String data = call.getString("data");
        if (filename == null || filename.trim().isEmpty() || data == null) {
            call.reject("filename and Base64 data are required");
            return;
        }
        String safeFilename = filename.trim();
        if (safeFilename.equals(".") || safeFilename.equals("..") || safeFilename.contains("/") || safeFilename.contains("\\")) {
            call.reject("filename must be a plain file name");
            return;
        }
        try {
            Uri uri = write(safeFilename, Base64.getDecoder().decode(data));
            JSObject result = new JSObject();
            result.put("uri", uri.toString());
            result.put("savedFileName", safeFilename);
            result.put("relativePath", "Download/RemoteTerminal");
            call.resolve(result);
        } catch (Exception error) {
            call.reject("Unable to save file: " + error.getMessage(), error);
        }
    }

    private Uri write(String filename, byte[] bytes) throws IOException {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, filename);
            values.put(MediaStore.Downloads.MIME_TYPE, "application/octet-stream");
            values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/RemoteTerminal");
            values.put(MediaStore.Downloads.IS_PENDING, 1);
            Uri uri = getContext().getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) throw new IOException("Could not create Downloads item");
            try (OutputStream stream = getContext().getContentResolver().openOutputStream(uri)) {
                if (stream == null) throw new IOException("Could not open Downloads item");
                stream.write(bytes);
            }
            values.clear();
            values.put(MediaStore.Downloads.IS_PENDING, 0);
            getContext().getContentResolver().update(uri, values, null, null);
            return uri;
        }
        File folder = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "RemoteTerminal");
        if (!folder.exists() && !folder.mkdirs()) throw new IOException("Could not create Downloads folder");
        File file = new File(folder, filename);
        try (FileOutputStream stream = new FileOutputStream(file)) { stream.write(bytes); }
        return Uri.fromFile(file);
    }
}
