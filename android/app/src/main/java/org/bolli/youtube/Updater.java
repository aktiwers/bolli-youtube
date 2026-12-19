package org.bolli.youtube;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageInstaller;
import android.os.Build;
import android.util.Log;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

/**
 * A newer version of the app installed from inside it (the page's src/youtube/api/update.ts, by the shell's
 * installUpdate): the APK fetched into the app's own cache, refused unless its SHA-256 is the one the page gives (from
 * Bolli's Homebrew list), and handed to Android's installer as a session (PackageInstaller: no file is shared with
 * another app). Android asks the viewer on a screen of its own, except, from Android 12, for an update of an app this
 * one installed before, or of itself, where the app asks it not to (USER_ACTION_NOT_REQUIRED, with the permission
 * UPDATE_PACKAGES_WITHOUT_USER_ACTION); it installs the APK only where it is signed as the app is. Each step goes to
 * the page (Told: window.bolliUpdate): fetching (percent), installing, asking (Android's screen shows), waiting
 * (nothing installed and nothing shown: quiet, where Android would ask or the viewer is back in the app; or the viewer
 * back from Android's screen without an answer, whose session stays for their Install now), failed (why; 'cancelled':
 * the viewer said no). An install of the app itself ends its process: nothing comes after. One at a time; the checked
 * APK is kept under its SHA-256, so a second try of the same release fetches nothing.
 */
final class Updater {
    private static final String TAG = "BolliUpdate";
    /** The installer's answer, back to this app alone (its package set on the intent) */
    private static final String ACTION = ".UPDATE_STATUS";
    private static final int CONNECT_MS = 15000;
    private static final int READ_MS = 30000;

    /** The page's side: step and detail */
    interface Told {
        void say(String step, String detail);
    }

    /** An install is on its way (the page asks one at a time; a second while one runs is let go) */
    private static boolean busy;
    /** The app's screen is in front (MainActivity: front): Android's screen is shown only over it, and Install by
     * itself installs nothing under a viewer who is back */
    private static volatile boolean inFront;
    /** Android's screen asked the viewer, no answer yet: its screen (null none), for which APK, and the page told */
    private static Intent asked;
    private static String askedFor;
    private static WeakReference<Told> askedTold;
    private static Context activeApp;
    private static BroadcastReceiver activeReceiver;

    private Updater() {
    }

    /** The update's APKs kept in the cache, let go of once Android has put the new version in place (the
     * install ends the app's process, so this comes as Android's word, MY_PACKAGE_REPLACED, after it) */
    public static final class Replaced extends BroadcastReceiver {
        @Override
        public void onReceive(Context c, Intent intent) {
            File[] kept = new File(c.getCacheDir(), "update").listFiles();
            if (kept != null) {
                for (File f : kept) {
                    f.delete();
                }
            }
        }
    }

    /** The app's screen came in front or went (MainActivity onResume, onPause). Back while Android's screen asked and
     * no answer came: the viewer left that screen (Home, another app); the page is told the update waits, the session
     * kept (Android's screen shown again at their Install now: start). Not let go here: the app may be in front a
     * moment after the viewer said yes, while Android installs */
    static synchronized void front(boolean front) {
        inFront = front;
        if (front && asked != null && askedTold != null) {
            Told t = askedTold.get();
            if (t != null) {
                t.say("waiting", "");
            }
        }
    }

    /** Fetches, checks and installs the APK at url (https) whose SHA-256 is sha256 (hex), off the page's thread.
     * quiet: the viewer is away (Install by itself); where Android would ask, or the viewer is back, nothing is
     * installed ('waiting'). With Android's screen still waiting for this APK: shown again where the viewer asks */
    static synchronized boolean start(Activity a, String url, String sha256, boolean quiet, Told told) {
        if (busy) {
            if (asked == null || !sha256.equals(askedFor)) {
                return false;
            }
            if (quiet || !inFront) {
                told.say("waiting", "");
            } else {
                told.say("asking", "");
                a.startActivity(asked);
            }
            return true;
        }
        busy = true;
        new Thread(() -> {
            try {
                File apk = fetch(a, url, sha256, told);
                if (apk != null && install(a, apk, sha256, quiet, told)) {
                    return;
                }
            } catch (Exception e) {
                Log.w(TAG, "update failed", e);
                told.say("failed", String.valueOf(e.getMessage()));
            }
            done();
        }, "update").start();
        return true;
    }

    private static synchronized void done() {
        busy = false;
        asked = null;
        askedFor = null;
        askedTold = null;
        unregisterActive();
    }

    private static synchronized void unregisterActive() {
        if (activeReceiver != null && activeApp != null) {
            try {
                activeApp.unregisterReceiver(activeReceiver);
            } catch (IllegalArgumentException ignored) {
                // Already unregistered
            }
            activeReceiver = null;
            activeApp = null;
        }
    }

    /** The checked APK in the cache, fetched where the one kept is not of this SHA-256; null where the one fetched is
     * not (it is let go) */
    private static File fetch(Context c, String url, String sha256, Told told) throws IOException, NoSuchAlgorithmException {
        File dir = new File(c.getCacheDir(), "update");
        if (!dir.isDirectory() && !dir.mkdirs()) {
            throw new IOException("no room in the cache");
        }
        File apk = new File(dir, sha256 + ".apk");
        // (an older release's kept APK, a broken fetch: let go)
        File[] old = dir.listFiles();
        if (old != null) {
            for (File f : old) {
                if (!f.equals(apk)) {
                    f.delete();
                }
            }
        }
        if (apk.isFile()) {
            MessageDigest sha = MessageDigest.getInstance("SHA-256");
            try (InputStream in = new FileInputStream(apk)) {
                pump(in, null, sha, 0, null);
            }
            if (sha256.equals(hex(sha.digest()))) {
                return apk;
            }
        }
        File part = new File(dir, "fetching");
        HttpURLConnection http = (HttpURLConnection) new URL(url).openConnection();
        http.setConnectTimeout(CONNECT_MS);
        http.setReadTimeout(READ_MS);
        // (GitHub sends a release's file from another address: followed, https to https)
        http.setInstanceFollowRedirects(true);
        try {
            int status = http.getResponseCode();
            if (status != 200) {
                throw new IOException("HTTP " + status);
            }
            MessageDigest sha = MessageDigest.getInstance("SHA-256");
            try (InputStream in = http.getInputStream(); OutputStream out = new FileOutputStream(part)) {
                pump(in, out, sha, http.getContentLength(), told);
            }
            if (!sha256.equals(hex(sha.digest()))) {
                part.delete();
                told.say("failed", "the APK is not the one the list names (its SHA-256 differs)");
                return null;
            }
            if (!part.renameTo(apk)) {
                throw new IOException("the APK could not be kept");
            }
            return apk;
        } finally {
            http.disconnect();
        }
    }

    /** Reads in to its end: into out and sha (each null: none), telling the percent of length (0: unknown, none told)
     * in steps of 5 (the page draws nothing anew between) */
    private static void pump(InputStream in, OutputStream out, MessageDigest sha, long length, Told told) throws IOException {
        byte[] buffer = new byte[64 * 1024];
        long got = 0;
        int toldAt = -1;
        for (int n; (n = in.read(buffer)) > 0; ) {
            if (out != null) {
                out.write(buffer, 0, n);
            }
            if (sha != null) {
                sha.update(buffer, 0, n);
            }
            got += n;
            if (told != null && length > 0) {
                int percent = (int) (got * 100 / length);
                if (percent / 5 != toldAt / 5) {
                    toldAt = percent;
                    told.say("fetching", String.valueOf(percent));
                }
            }
        }
    }

    /** Hands the APK to Android's installer; its answer comes to a receiver of this app's own. False: nothing was handed
     * over (quiet, the viewer back in the app: 'waiting'), the install is over */
    private static boolean install(Activity a, File apk, String sha256, boolean quiet, Told told) throws IOException {
        Context app = a.getApplicationContext();
        PackageInstaller installer = app.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(app.getPackageName());
        params.setSize(apk.length());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        }
        int id = installer.createSession(params);
        PackageInstaller.Session session = installer.openSession(id);
        try {
            try (InputStream in = new FileInputStream(apk); OutputStream out = session.openWrite("app.apk", 0, apk.length())) {
                pump(in, out, null, 0, null);
                session.fsync(out);
            }
            if (quiet && inFront) {
                // (the viewer back in the app while it was fetched: not installed under them; offered, the APK kept)
                session.abandon();
                told.say("waiting", "");
                return false;
            }
            String action = app.getPackageName() + ACTION;
            final WeakReference<Activity> activityRef = new WeakReference<>(a);
            final WeakReference<Told> toldRef = new WeakReference<>(told);
            BroadcastReceiver answer = new BroadcastReceiver() {
                @Override
                public void onReceive(Context c, Intent intent) {
                    Told t = toldRef.get();
                    int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
                    if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                        Intent ask = askOf(intent);
                        Activity act = activityRef.get();
                        if (quiet || ask == null || !inFront || act == null || act.isFinishing() || act.isDestroyed()) {
                            // (the viewer away, Android not let to show its screen over another app: offered as the app
                            // is next in front, by a session of its own; this one let go, the APK kept)
                            try {
                                installer.abandonSession(id);
                            } catch (RuntimeException e) {
                                Log.w(TAG, "the waiting session stays", e);
                            }
                            if (t != null) {
                                t.say("waiting", "");
                            }
                        } else {
                            synchronized (Updater.class) {
                                asked = ask.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                                askedFor = sha256;
                                askedTold = toldRef;
                            }
                            if (t != null) {
                                t.say("asking", "");
                            }
                            act.startActivity(asked);
                            return;
                        }
                    } else if (status == PackageInstaller.STATUS_SUCCESS) {
                        if (t != null) {
                            t.say("done", "");
                        }
                    } else {
                        String why = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
                        if (t != null) {
                            t.say("failed", status == PackageInstaller.STATUS_FAILURE_ABORTED ? "cancelled" : why != null ? why : "status " + status);
                        }
                    }
                    try {
                        c.unregisterReceiver(this);
                    } catch (IllegalArgumentException e) {
                        // (let go already)
                    }
                    done();
                }
            };
            boolean registered = false;
            try {
                unregisterActive();
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    app.registerReceiver(answer, new IntentFilter(action), Context.RECEIVER_NOT_EXPORTED);
                } else {
                    app.registerReceiver(answer, new IntentFilter(action));
                }
                registered = true;
                synchronized (Updater.class) {
                    activeApp = app;
                    activeReceiver = answer;
                }
                // (mutable: the installer fills in its answer; explicit, to this app alone)
                int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0);
                PendingIntent back = PendingIntent.getBroadcast(app, id, new Intent(action).setPackage(app.getPackageName()), flags);
                told.say("installing", "");
                session.commit(back.getIntentSender());
                return true;
            } catch (RuntimeException e) {
                if (registered) {
                    unregisterActive();
                }
                throw e;
            }
        } catch (IOException | RuntimeException e) {
            session.abandon();
            throw e;
        } finally {
            session.close();
        }
    }

    /** The screen Android asks the viewer on, as its answer carries it (typed from Android 14: Android 13's typed
     * reading has a fault of its own, as AndroidX's IntentCompat says) */
    @SuppressWarnings("deprecation")
    private static Intent askOf(Intent answer) {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE ? answer.getParcelableExtra(Intent.EXTRA_INTENT, Intent.class)
            : (Intent) answer.getParcelableExtra(Intent.EXTRA_INTENT);
    }

    private static String hex(byte[] bytes) {
        StringBuilder s = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            s.append(Character.forDigit((b >> 4) & 15, 16)).append(Character.forDigit(b & 15, 16));
        }
        return s.toString();
    }
}
