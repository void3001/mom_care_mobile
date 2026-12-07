package com.karthik.momcare;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import androidx.core.content.pm.PackageInfoCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.plugin.WebView;
import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

@CapacitorPlugin(name = "MomCareUpdater")
public class MomCareUpdaterPlugin extends Plugin {

    public static final String OTA_PREFS_NAME = "MomCareOtaPrefs";
    public static final String KEY_OTA_VERSION = "ota_version";
    public static final String KEY_OTA_VERSION_CODE = "ota_version_code";
    public static final String KEY_OTA_PATH = "ota_path";

    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    public static void clearStaleOtaIfApkNewer(Context context) {
        try {
            PackageInfo pInfo = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            long apkCode = PackageInfoCompat.getLongVersionCode(pInfo);
            SharedPreferences otaPrefs = context.getSharedPreferences(OTA_PREFS_NAME, Activity.MODE_PRIVATE);
            long otaCode = otaPrefs.getLong(KEY_OTA_VERSION_CODE, 0L);
            String otaPath = otaPrefs.getString(KEY_OTA_PATH, null);

            boolean otaMissing = (otaPath != null && !new File(otaPath, "index.html").exists());
            if ((otaCode > 0 && apkCode > otaCode) || otaMissing) {
                otaPrefs.edit().clear().apply();
                SharedPreferences webPrefs = context.getSharedPreferences(WebView.WEBVIEW_PREFS_NAME, Activity.MODE_PRIVATE);
                webPrefs.edit().remove(WebView.CAP_SERVER_PATH).apply();
            }
        } catch (Exception ignored) {
        }
    }

    @PluginMethod
    public void getEmbeddedConfig(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("groqApiKey", BuildConfig.GROQ_API_KEY != null ? BuildConfig.GROQ_API_KEY : "");
        ret.put("telegramBotToken", BuildConfig.TELEGRAM_BOT_TOKEN != null ? BuildConfig.TELEGRAM_BOT_TOKEN : "");
        ret.put("telegramChatId", BuildConfig.TELEGRAM_CHAT_ID != null ? BuildConfig.TELEGRAM_CHAT_ID : "");
        call.resolve(ret);
    }

    @PluginMethod
    public void getInstalledVersion(PluginCall call) {
        try {
            Context ctx = getContext();
            PackageInfo pInfo = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            String apkVersionName = pInfo.versionName != null ? pInfo.versionName : "1.0.0";
            long apkVersionCode = PackageInfoCompat.getLongVersionCode(pInfo);

            SharedPreferences otaPrefs = ctx.getSharedPreferences(OTA_PREFS_NAME, Activity.MODE_PRIVATE);
            String otaVersion = otaPrefs.getString(KEY_OTA_VERSION, null);
            long otaVersionCode = otaPrefs.getLong(KEY_OTA_VERSION_CODE, 0L);
            String otaPath = otaPrefs.getString(KEY_OTA_PATH, null);

            boolean isOtaActive = otaPath != null
                && new File(otaPath, "index.html").exists()
                && otaVersionCode >= apkVersionCode;

            JSObject ret = new JSObject();
            ret.put("apkVersionName", apkVersionName);
            ret.put("apkVersionCode", apkVersionCode);
            ret.put("activeVersion", isOtaActive && otaVersion != null ? otaVersion : apkVersionName);
            ret.put("activeVersionCode", isOtaActive ? otaVersionCode : apkVersionCode);
            ret.put("isOtaActive", isOtaActive);
            ret.put("serverBasePath", bridge.getServerBasePath());
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Failed to read installed version: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void downloadAndApply(PluginCall call) {
        String bundleUrl = call.getString("url");
        String version = call.getString("version", "0.0.0");
        Integer versionCodeObj = call.getInt("versionCode", 1);
        int versionCode = versionCodeObj != null ? versionCodeObj : 1;

        if (bundleUrl == null || (!bundleUrl.startsWith("https://") && !bundleUrl.startsWith("http://"))) {
            call.reject("Invalid bundle URL");
            return;
        }

        executor.execute(() -> {
            File tempZip = new File(getContext().getCacheDir(), "momcare_ota_" + System.currentTimeMillis() + ".zip");
            File bundlesRoot = new File(getContext().getFilesDir(), "ota_bundles");
            File extractDir = new File(bundlesRoot, "v" + versionCode + "_" + System.currentTimeMillis());

            try {
                downloadFileWithRedirects(bundleUrl, tempZip, 5);
                if (!extractDir.exists() && !extractDir.mkdirs()) {
                    throw new IOException("Could not create OTA target directory");
                }
                unzipSafely(tempZip, extractDir);

                File webRoot = resolveWebRoot(extractDir);
                if (webRoot == null) {
                    throw new IOException("Downloaded bundle does not contain index.html");
                }

                String finalPath = webRoot.getAbsolutePath();

                SharedPreferences webPrefs = getContext().getSharedPreferences(WebView.WEBVIEW_PREFS_NAME, Activity.MODE_PRIVATE);
                webPrefs.edit().putString(WebView.CAP_SERVER_PATH, finalPath).apply();

                SharedPreferences otaPrefs = getContext().getSharedPreferences(OTA_PREFS_NAME, Activity.MODE_PRIVATE);
                otaPrefs.edit()
                    .putString(KEY_OTA_VERSION, version)
                    .putLong(KEY_OTA_VERSION_CODE, versionCode)
                    .putString(KEY_OTA_PATH, finalPath)
                    .apply();

                cleanupOldBundles(bundlesRoot, extractDir);

                JSObject res = new JSObject();
                res.put("ok", true);
                res.put("activeVersion", version);
                res.put("activeVersionCode", versionCode);
                res.put("serverBasePath", finalPath);

                Activity activity = getActivity();
                if (activity != null) {
                    activity.runOnUiThread(() -> {
                        bridge.setServerBasePath(finalPath);
                        call.resolve(res);
                    });
                } else {
                    call.resolve(res);
                }
            } catch (Exception e) {
                deleteRecursive(extractDir);
                call.reject("OTA update failed: " + e.getMessage(), e);
            } finally {
                if (tempZip.exists()) {
                    tempZip.delete();
                }
            }
        });
    }

    @PluginMethod
    public void resetToBuiltIn(PluginCall call) {
        try {
            SharedPreferences webPrefs = getContext().getSharedPreferences(WebView.WEBVIEW_PREFS_NAME, Activity.MODE_PRIVATE);
            webPrefs.edit().remove(WebView.CAP_SERVER_PATH).apply();

            SharedPreferences otaPrefs = getContext().getSharedPreferences(OTA_PREFS_NAME, Activity.MODE_PRIVATE);
            otaPrefs.edit().clear().apply();

            File bundlesRoot = new File(getContext().getFilesDir(), "ota_bundles");
            deleteRecursive(bundlesRoot);

            Activity activity = getActivity();
            if (activity != null) {
                activity.runOnUiThread(() -> {
                    bridge.setServerAssetPath("public");
                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    call.resolve(ret);
                });
            } else {
                JSObject ret = new JSObject();
                ret.put("ok", true);
                call.resolve(ret);
            }
        } catch (Exception e) {
            call.reject("Failed to reset to built-in bundle: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void saveFileToDownloads(PluginCall call) {
        String filename = call.getString("filename");
        String base64 = call.getString("base64");
        String mimeType = call.getString("mimeType", "application/pdf");

        if (filename == null || filename.trim().isEmpty() || base64 == null || base64.isEmpty()) {
            call.reject("Missing filename or file content");
            return;
        }
        String safeName = filename.replaceAll("[^a-zA-Z0-9._-]", "_");

        executor.execute(() -> {
            try {
                byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                    values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/MomCare");
                    ContentResolver resolver = getContext().getContentResolver();
                    Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) {
                        throw new IOException("MediaStore failed to create Download entry");
                    }
                    try (OutputStream out = resolver.openOutputStream(uri)) {
                        if (out == null) throw new IOException("Failed to open output stream");
                        out.write(bytes);
                    }
                } else {
                    File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "MomCare");
                    if (!dir.exists() && !dir.mkdirs()) {
                        throw new IOException("Could not create Downloads/MomCare directory");
                    }
                    File outFile = new File(dir, safeName);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        fos.write(bytes);
                    }
                }
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("filename", safeName);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Save to Downloads failed: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void checkManifest(PluginCall call) {
        String rawUrl = call.getString("url");
        if (rawUrl == null || (!rawUrl.startsWith("https://") && !rawUrl.startsWith("http://"))) {
            call.reject("Invalid manifest URL");
            return;
        }
        executor.execute(() -> {
            try {
                String jsonBody = fetchTextWithRedirects(rawUrl, 5);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("body", jsonBody);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject(e.getMessage(), e);
            }
        });
    }

    private String resolveOtaUrl(String urlStr) {
        String token = BuildConfig.GITHUB_OTA_TOKEN != null ? BuildConfig.GITHUB_OTA_TOKEN.trim() : "";
        if (!token.isEmpty() && urlStr.startsWith("https://raw.githubusercontent.com/")) {
            String rest = urlStr.substring("https://raw.githubusercontent.com/".length());
            int qIdx = rest.indexOf('?');
            if (qIdx >= 0) rest = rest.substring(0, qIdx);
            String[] parts = rest.split("/", 4);
            if (parts.length == 4) {
                return "https://api.github.com/repos/" + parts[0] + "/" + parts[1] + "/contents/" + parts[3] + "?ref=" + parts[2];
            }
        }
        return urlStr;
    }

    private void applyGitHubAuthIfApplicable(HttpURLConnection conn, String urlStr) {
        String token = BuildConfig.GITHUB_OTA_TOKEN != null ? BuildConfig.GITHUB_OTA_TOKEN.trim() : "";
        if (token.isEmpty()) return;
        try {
            String host = new URL(urlStr).getHost();
            if (host != null && (host.equals("api.github.com") || host.equals("raw.githubusercontent.com") || host.equals("github.com"))) {
                conn.setRequestProperty("Authorization", "Bearer " + token);
                if (host.equals("api.github.com")) {
                    conn.setRequestProperty("Accept", "application/vnd.github.raw+json");
                }
            }
        } catch (Exception ignored) {
        }
    }

    private String fetchTextWithRedirects(String urlStr, int maxRedirects) throws IOException {
        String currentUrl = resolveOtaUrl(urlStr);
        for (int i = 0; i <= maxRedirects; i++) {
            HttpURLConnection conn = (HttpURLConnection) new URL(currentUrl).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(12000);
            conn.setReadTimeout(15000);
            conn.setRequestProperty("Cache-Control", "no-cache");
            conn.setRequestProperty("User-Agent", "MomCare-Android-OTA");
            applyGitHubAuthIfApplicable(conn, currentUrl);
            int code = conn.getResponseCode();

            if (code == HttpURLConnection.HTTP_MOVED_TEMP
                || code == HttpURLConnection.HTTP_MOVED_PERM
                || code == HttpURLConnection.HTTP_SEE_OTHER
                || code == 307
                || code == 308) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.isEmpty()) throw new IOException("Redirect without Location");
                currentUrl = new URL(new URL(currentUrl), location).toString();
                continue;
            }
            if (code < 200 || code >= 300) {
                conn.disconnect();
                throw new IOException("HTTP " + code);
            }
            try (InputStream in = new BufferedInputStream(conn.getInputStream());
                 ByteArrayOutputStream baos = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[4096];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    baos.write(buffer, 0, read);
                }
                return baos.toString(StandardCharsets.UTF_8.name());
            } finally {
                conn.disconnect();
            }
        }
        throw new IOException("Too many redirects");
    }

    private void downloadFileWithRedirects(String urlStr, File dest, int maxRedirects) throws IOException {
        String currentUrl = resolveOtaUrl(urlStr);
        for (int i = 0; i <= maxRedirects; i++) {
            HttpURLConnection conn = (HttpURLConnection) new URL(currentUrl).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(20000);
            conn.setReadTimeout(30000);
            conn.setRequestProperty("Cache-Control", "no-cache");
            conn.setRequestProperty("User-Agent", "MomCare-Android-OTA");
            applyGitHubAuthIfApplicable(conn, currentUrl);
            int code = conn.getResponseCode();

            if (code == HttpURLConnection.HTTP_MOVED_TEMP
                || code == HttpURLConnection.HTTP_MOVED_PERM
                || code == HttpURLConnection.HTTP_SEE_OTHER
                || code == 307
                || code == 308) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.isEmpty()) {
                    throw new IOException("Redirect without Location header");
                }
                currentUrl = new URL(new URL(currentUrl), location).toString();
                continue;
            }

            if (code < 200 || code >= 300) {
                conn.disconnect();
                throw new IOException("HTTP " + code + " while downloading update bundle");
            }

            try (InputStream in = new BufferedInputStream(conn.getInputStream());
                 FileOutputStream fos = new FileOutputStream(dest)) {
                byte[] buffer = new byte[8192];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    fos.write(buffer, 0, read);
                }
            } finally {
                conn.disconnect();
            }
            return;
        }
        throw new IOException("Too many redirects while downloading update");
    }

    private void unzipSafely(File zipFile, File targetDir) throws IOException {
        String canonicalBase = targetDir.getCanonicalPath();
        try (ZipInputStream zis = new ZipInputStream(new BufferedInputStream(new FileInputStream(zipFile)))) {
            ZipEntry entry;
            byte[] buffer = new byte[8192];
            while ((entry = zis.getNextEntry()) != null) {
                String entryName = entry.getName().replace('\\', '/');
                File outFile = new File(targetDir, entryName);
                String canonicalOut = outFile.getCanonicalPath();
                if (!canonicalOut.equals(canonicalBase) && !canonicalOut.startsWith(canonicalBase + File.separator)) {
                    throw new IOException("Unsafe zip entry: " + entryName);
                }
                if (entry.isDirectory()) {
                    if (!outFile.exists() && !outFile.mkdirs()) {
                        throw new IOException("Failed to create directory: " + outFile);
                    }
                } else {
                    File parent = outFile.getParentFile();
                    if (parent != null && !parent.exists() && !parent.mkdirs()) {
                        throw new IOException("Failed to create parent directory: " + parent);
                    }
                    try (BufferedOutputStream bos = new BufferedOutputStream(new FileOutputStream(outFile))) {
                        int len;
                        while ((len = zis.read(buffer)) != -1) {
                            bos.write(buffer, 0, len);
                        }
                    }
                }
                zis.closeEntry();
            }
        }
    }

    private File resolveWebRoot(File extractDir) {
        if (new File(extractDir, "index.html").exists()) {
            return extractDir;
        }
        File wwwSub = new File(extractDir, "www");
        if (new File(wwwSub, "index.html").exists()) {
            return wwwSub;
        }
        File[] children = extractDir.listFiles(File::isDirectory);
        if (children != null && children.length == 1 && new File(children[0], "index.html").exists()) {
            return children[0];
        }
        return null;
    }

    private void cleanupOldBundles(File bundlesRoot, File keepDir) {
        File[] dirs = bundlesRoot.listFiles();
        if (dirs == null) return;
        for (File f : dirs) {
            if (!f.getAbsolutePath().equals(keepDir.getAbsolutePath())) {
                deleteRecursive(f);
            }
        }
    }

    private void deleteRecursive(File file) {
        if (file == null || !file.exists()) return;
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) {
                    deleteRecursive(child);
                }
            }
        }
        file.delete();
    }
}
