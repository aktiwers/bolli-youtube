package org.bolli.youtube;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import android.view.ViewGroup;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.concurrent.atomic.AtomicBoolean;

/** Short-lived WebView provider that retrieves and caches YouTube guest session metadata (visitorData and a
 * page-issued PO token when available) and immediately destroys its WebView once retrieval finishes, times out,
 * or the activity stops. Only reads values legitimately exposed by YouTube's loaded page context. */
final class PoTokenProvider {
    private static final String PREFS = "guest-session";
    private static final String KEY_VISITOR = "visitorData";
    private static final String KEY_PO_TOKEN = "poToken";
    private static final String KEY_AT = "fetchedAtMs";
    private static final String KEY_CLIENT = "clientProfile";

    private static final long VISITOR_TTL_MS = 7L * 24L * 3600L * 1000L;
    private static final long PO_TOKEN_TTL_MS = 6L * 3600L * 1000L;
    private static final long FETCH_TIMEOUT_MS = 10000L;
    private static final long PROBE_DELAY_MS = 600L;
    private static final int MAX_PROBES = 12;

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static WebView activeWeb;
    private static Runnable activeTimeout;
    private static Runnable activeProbe;

    interface Callback {
        void onResult(String json);
    }

    private PoTokenProvider() {}

    static synchronized String getClientProfile(Context context) {
        String profile = prefs(context).getString(KEY_CLIENT, "auto");
        return profile != null && !profile.isEmpty() ? profile : "auto";
    }

    static synchronized void setClientProfile(Context context, String profile) {
        String clean = profile == null || profile.trim().isEmpty() ? "auto" : profile.trim().toLowerCase();
        prefs(context).edit().putString(KEY_CLIENT, clean).apply();
    }

    static synchronized String getCachedJson(Context context) {
        SharedPreferences p = prefs(context);
        long now = System.currentTimeMillis();
        long at = p.getLong(KEY_AT, 0L);
        String visitor = p.getString(KEY_VISITOR, "");
        String poToken = p.getString(KEY_PO_TOKEN, "");
        if (at <= 0L || now - at > VISITOR_TTL_MS) {
            visitor = "";
            poToken = "";
        } else if (now - at > PO_TOKEN_TTL_MS) {
            poToken = "";
        }
        return toJson(visitor, poToken, at, getClientProfile(context));
    }

    static synchronized String getCachedPoToken(Context context) {
        SharedPreferences p = prefs(context);
        long at = p.getLong(KEY_AT, 0L);
        if (at <= 0L || System.currentTimeMillis() - at > PO_TOKEN_TTL_MS) {
            return "";
        }
        String token = p.getString(KEY_PO_TOKEN, "");
        return token != null ? token : "";
    }

    static synchronized void clearCache(Context context) {
        prefs(context).edit().remove(KEY_VISITOR).remove(KEY_PO_TOKEN).remove(KEY_AT).apply();
    }

    static void fetchAsync(Context context, boolean forceRefresh, String clientProfile, Callback callback) {
        final Context appContext = context.getApplicationContext();
        if (clientProfile != null && !clientProfile.isEmpty()) {
            setClientProfile(appContext, clientProfile);
        }
        if (!forceRefresh) {
            String cached = getCachedJson(appContext);
            try {
                JSONObject o = new JSONObject(cached);
                if (!o.optString("visitorData").isEmpty() && !o.optString("poToken").isEmpty()) {
                    callback.onResult(cached);
                    return;
                }
            } catch (JSONException ignored) {
                // Fall through to refresh
            }
        } else {
            clearCache(appContext);
        }

        final String profile = getClientProfile(appContext);
        MAIN.post(() -> startWebViewFetch(appContext, profile, callback));
    }

    @SuppressLint("SetJavaScriptEnabled")
    private static void startWebViewFetch(Context appContext, String profile, Callback callback) {
        destroyActive();
        final AtomicBoolean finished = new AtomicBoolean(false);
        final WebView wv;
        try {
            wv = new WebView(appContext);
        } catch (RuntimeException e) {
            callback.onResult(getCachedJson(appContext));
            return;
        }
        activeWeb = wv;

        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setLoadsImagesAutomatically(false);
        s.setBlockNetworkImage(true);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        if ("tv".equals(profile) && BuildConfig.USER_AGENT != null) {
            s.setUserAgentString(BuildConfig.USER_AGENT);
        }

        final Runnable finishWithCache = () -> {
            if (finished.compareAndSet(false, true)) {
                destroyActive();
                callback.onResult(getCachedJson(appContext));
            }
        };
        activeTimeout = finishWithCache;
        MAIN.postDelayed(finishWithCache, FETCH_TIMEOUT_MS);

        final int[] probes = { 0 };
        final String probeJs = "(function(){"
                + "var v='';var p='';"
                + "try{if(window.ytcfg&&typeof window.ytcfg.get==='function'){v=window.ytcfg.get('VISITOR_DATA')||'';p=window.ytcfg.get('PO_TOKEN')||window.ytcfg.get('SERVICE_INTEGRITY_PO_TOKEN')||'';}}catch(e){}"
                + "try{if(!v&&window.yt&&window.yt.config_){v=window.yt.config_.VISITOR_DATA||'';}}catch(e){}"
                + "try{if(!p&&window.ytInitialPlayerResponse&&window.ytInitialPlayerResponse.serviceIntegrityDimensions){p=window.ytInitialPlayerResponse.serviceIntegrityDimensions.poToken||'';}}catch(e){}"
                + "if(!v){var m=/" + "\\\"VISITOR_DATA\\\":\\\"(Cg[A-Za-z0-9_%-]{20,})\\\"/.exec(document.documentElement?document.documentElement.innerHTML:'');if(m)v=m[1];}"
                + "if(!p){var pm=/[?&]pot=([A-Za-z0-9_%=-]{16,})/.exec(location.href||'');if(pm)p=decodeURIComponent(pm[1]);}"
                + "return JSON.stringify({visitorData:v,poToken:p});"
                + "})();";

        final Runnable[] schedule = new Runnable[1];
        schedule[0] = () -> {
            if (finished.get() || activeWeb != wv) {
                return;
            }
            wv.evaluateJavascript(probeJs, raw -> {
                if (finished.get()) {
                    return;
                }
                String visitor = "";
                String poToken = "";
                if (raw != null && !"null".equals(raw)) {
                    try {
                        String unwrapped = new JSONObject("{\"v\":" + raw + "}").optString("v", "");
                        if (!unwrapped.isEmpty()) {
                            JSONObject parsed = new JSONObject(unwrapped);
                            visitor = parsed.optString("visitorData", "");
                            poToken = parsed.optString("poToken", "");
                        }
                    } catch (JSONException ignored) {
                        // Keep probing until timeout
                    }
                }
                if (!visitor.isEmpty() || !poToken.isEmpty()) {
                    saveSession(appContext, visitor, poToken);
                }
                probes[0]++;
                if ((!visitor.isEmpty() && !poToken.isEmpty()) || probes[0] >= MAX_PROBES) {
                    if (finished.compareAndSet(false, true)) {
                        String out = getCachedJson(appContext);
                        destroyActive();
                        callback.onResult(out);
                    }
                } else {
                    activeProbe = schedule[0];
                    MAIN.postDelayed(schedule[0], PROBE_DELAY_MS);
                }
            });
        };

        wv.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                if (!finished.get() && activeWeb == wv) {
                    activeProbe = schedule[0];
                    MAIN.postDelayed(schedule[0], PROBE_DELAY_MS);
                }
            }
        });

        String targetUrl = "tv".equals(profile) ? "https://www.youtube.com/tv" : "https://www.youtube.com/?hl=en&persist_hl=1";
        wv.loadUrl(targetUrl);
    }

    /** Immediately cancels any pending probe/timeout and destroys the short-lived WebView. */
    static void destroyActive() {
        Runnable run = () -> {
            if (activeTimeout != null) {
                MAIN.removeCallbacks(activeTimeout);
                activeTimeout = null;
            }
            if (activeProbe != null) {
                MAIN.removeCallbacks(activeProbe);
                activeProbe = null;
            }
            WebView wv = activeWeb;
            activeWeb = null;
            if (wv != null) {
                try {
                    if (wv.getParent() instanceof ViewGroup) {
                        ((ViewGroup) wv.getParent()).removeView(wv);
                    }
                    wv.stopLoading();
                    wv.clearHistory();
                    wv.loadUrl("about:blank");
                    wv.removeAllViews();
                    wv.destroy();
                } catch (RuntimeException ignored) {
                    // Best-effort teardown
                }
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            run.run();
        } else {
            MAIN.post(run);
        }
    }

    private static synchronized void saveSession(Context context, String visitor, String poToken) {
        SharedPreferences p = prefs(context);
        SharedPreferences.Editor ed = p.edit();
        if (visitor != null && !visitor.isEmpty()) {
            ed.putString(KEY_VISITOR, visitor);
        }
        if (poToken != null && !poToken.isEmpty()) {
            ed.putString(KEY_PO_TOKEN, poToken);
        }
        ed.putLong(KEY_AT, System.currentTimeMillis());
        ed.apply();
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static String toJson(String visitor, String poToken, long at, String clientProfile) {
        JSONObject o = new JSONObject();
        try {
            o.put("visitorData", visitor != null ? visitor : "");
            o.put("poToken", poToken != null ? poToken : "");
            o.put("at", at);
            o.put("clientProfile", clientProfile != null ? clientProfile : "auto");
        } catch (JSONException ignored) {
            return "{}";
        }
        return o.toString();
    }
}
