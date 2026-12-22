package com.local.macrodeck.companion;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.graphics.Bitmap;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.util.LruCache;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.JsResult;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends Activity {

    private static final String PREFS = "macrodeck_companion_prefs";
    private static final String KEY_MODE = "mode"; // auto | usb | wifi
    private static final String KEY_HOST = "host";
    private static final String KEY_HTTP_PORT = "http_port";
    private static final String KEY_HTTPS_PORT = "https_port";
    private static final String KEY_USE_HTTPS = "use_https";
    private static final String KEY_AUTO_CONNECT = "auto_connect";
    private static final String KEY_KEEP_AWAKE = "keep_awake";
    private static final String KEY_FULLSCREEN = "fullscreen";
    private static final String KEY_SHOW_FAB = "show_fab";
    private static final String KEY_ORIENTATION = "orientation"; // auto | landscape | portrait
    private static final String KEY_PINNED_CA_B64 = "pinned_ca_b64";
    private static final String KEY_PINNED_CA_FP = "pinned_ca_fp";
    private static final String KEY_PINNED_CA_SUBJECT = "pinned_ca_subject";

    private static final String DEFAULT_HOST = "192.168.0.115";
    private static final int DEFAULT_HTTP_PORT = 8193;
    private static final int DEFAULT_HTTPS_PORT = 8194;
    private static final String USB_HOST = "127.0.0.1";

    private SharedPreferences prefs;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private WebView webView;
    private TextView fabMenu;
    private LinearLayout errorPanel;
    private TextView errorTitle;
    private TextView errorMessage;
    private Button btnErrorSwitch;
    private ScrollView setupPanel;

    private TextView modeAuto, modeUsb, modeWifi, modeHint;
    private EditText inputHost, inputHttpPort, inputHttpsPort;
    private Switch switchHttps, switchAutoConnect, switchKeepAwake, switchFullscreen, switchFab;
    private TextView caStatus, statusText;
    private Button btnTrustCa, btnConnect, btnTest;
    private TextView orientAuto, orientLandscape, orientPortrait;

    private String selectedMode = "auto";
    private String selectedOrientation = "auto";
    private String activeTransport = "usb"; // usb | wifi
    private String activeHost = USB_HOST;
    private String activeUrl = null;
    private boolean deckLoadedOnce = false;
    private boolean currentLoadFailed = false;
    private boolean bridgeReloadAttempted = false;
    private boolean isResumed = false;
    private boolean isProbing = false;
    private int autoRetryAttempt = 0;
    private Runnable pendingRetryRunnable = null;
    private ConnectivityManager connectivityManager = null;
    private ConnectivityManager.NetworkCallback networkCallback = null;
    private X509Certificate pinnedCaCert = null;
    private String navBridgeScript = "";
    private volatile String latestNavStateJson = null;

    private static final String LOG_TAG = "MDNav";
    private final LruCache<String, MacroDeckClient.CachedResource> iconMemoryCache =
            new LruCache<String, MacroDeckClient.CachedResource>(24 * 1024 * 1024) {
                @Override
                protected int sizeOf(String key, MacroDeckClient.CachedResource value) {
                    return value != null && value.bytes != null ? value.bytes.length : 1;
                }
            };
    private File iconDiskCacheDir = null;
    private static final String SW_KILL_SCRIPT =
            "self.addEventListener('install', function(){ self.skipWaiting(); });\n"
          + "self.addEventListener('activate', function(e){ e.waitUntil(caches.keys().then(function(ks){"
          + "return Promise.all(ks.map(function(k){ return caches.delete(k); }));"
          + "}).then(function(){ return self.registration.unregister(); })); });\n";

    // For draggable FAB
    private float fabDownRawX, fabDownRawY, fabStartX, fabStartY;
    private boolean fabDragged = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        iconDiskCacheDir = new File(getCacheDir(), "md_icons");
        if (!iconDiskCacheDir.exists()) {
            iconDiskCacheDir.mkdirs();
        }
        navBridgeScript = loadNavBridgeScript();
        bindViews();
        loadPrefs();
        setupWebView();
        setupListeners();
        applyDisplayOptions();
        updateCaStatusUi();

        if (switchAutoConnect.isChecked()) {
            connectSmart();
        } else {
            showSetup();
        }
    }

    private void bindViews() {
        webView = findViewById(R.id.webview);
        fabMenu = findViewById(R.id.fab_menu);
        errorPanel = findViewById(R.id.error_panel);
        errorTitle = findViewById(R.id.error_title);
        errorMessage = findViewById(R.id.error_message);
        btnErrorSwitch = findViewById(R.id.btn_error_switch);
        setupPanel = findViewById(R.id.setup_panel);

        modeAuto = findViewById(R.id.mode_auto);
        modeUsb = findViewById(R.id.mode_usb);
        modeWifi = findViewById(R.id.mode_wifi);
        modeHint = findViewById(R.id.mode_hint);

        inputHost = findViewById(R.id.input_host);
        inputHttpPort = findViewById(R.id.input_http_port);
        inputHttpsPort = findViewById(R.id.input_https_port);

        switchHttps = findViewById(R.id.switch_https);
        caStatus = findViewById(R.id.ca_status);
        btnTrustCa = findViewById(R.id.btn_trust_ca);
        statusText = findViewById(R.id.status_text);
        btnConnect = findViewById(R.id.btn_connect);
        btnTest = findViewById(R.id.btn_test);

        switchAutoConnect = findViewById(R.id.switch_autoconnect);
        switchKeepAwake = findViewById(R.id.switch_keep_awake);
        switchFullscreen = findViewById(R.id.switch_fullscreen);
        switchFab = findViewById(R.id.switch_fab);

        orientAuto = findViewById(R.id.orient_auto);
        orientLandscape = findViewById(R.id.orient_landscape);
        orientPortrait = findViewById(R.id.orient_portrait);
    }

    private void loadPrefs() {
        selectedMode = prefs.getString(KEY_MODE, "auto");
        inputHost.setText(prefs.getString(KEY_HOST, DEFAULT_HOST));
        inputHttpPort.setText(String.valueOf(prefs.getInt(KEY_HTTP_PORT, DEFAULT_HTTP_PORT)));
        inputHttpsPort.setText(String.valueOf(prefs.getInt(KEY_HTTPS_PORT, DEFAULT_HTTPS_PORT)));
        switchHttps.setChecked(prefs.getBoolean(KEY_USE_HTTPS, false));
        switchAutoConnect.setChecked(prefs.getBoolean(KEY_AUTO_CONNECT, true));
        switchKeepAwake.setChecked(prefs.getBoolean(KEY_KEEP_AWAKE, true));
        switchFullscreen.setChecked(prefs.getBoolean(KEY_FULLSCREEN, true));
        switchFab.setChecked(prefs.getBoolean(KEY_SHOW_FAB, true));
        selectedOrientation = prefs.getString(KEY_ORIENTATION, "auto");

        try {
            pinnedCaCert = MacroDeckClient.decodeBase64Cert(prefs.getString(KEY_PINNED_CA_B64, null));
        } catch (Exception e) {
            pinnedCaCert = null;
        }

        updateModeUi();
        updateOrientationUi();
    }

    private void savePrefs() {
        prefs.edit()
                .putString(KEY_MODE, selectedMode)
                .putString(KEY_HOST, getWifiHost())
                .putInt(KEY_HTTP_PORT, getHttpPort())
                .putInt(KEY_HTTPS_PORT, getHttpsPort())
                .putBoolean(KEY_USE_HTTPS, switchHttps.isChecked())
                .putBoolean(KEY_AUTO_CONNECT, switchAutoConnect.isChecked())
                .putBoolean(KEY_KEEP_AWAKE, switchKeepAwake.isChecked())
                .putBoolean(KEY_FULLSCREEN, switchFullscreen.isChecked())
                .putBoolean(KEY_SHOW_FAB, switchFab.isChecked())
                .putString(KEY_ORIENTATION, selectedOrientation)
                .apply();
    }

    private String getWifiHost() {
        String h = inputHost.getText().toString().trim();
        // Strip accidental protocol or trailing slash
        if (h.startsWith("http://")) h = h.substring(7);
        if (h.startsWith("https://")) h = h.substring(8);
        int slash = h.indexOf('/');
        if (slash >= 0) h = h.substring(0, slash);
        int colon = h.indexOf(':');
        if (colon >= 0) h = h.substring(0, colon);
        return h.isEmpty() ? DEFAULT_HOST : h;
    }

    private int parsePort(EditText edit, int fallback) {
        try {
            int p = Integer.parseInt(edit.getText().toString().trim());
            if (p >= 1 && p <= 65535) return p;
        } catch (Exception ignored) {
        }
        return fallback;
    }

    private int getHttpPort() {
        return parsePort(inputHttpPort, DEFAULT_HTTP_PORT);
    }

    private int getHttpsPort() {
        return parsePort(inputHttpsPort, DEFAULT_HTTPS_PORT);
    }

    private void setupWebView() {
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        if (Build.VERSION.SDK_INT >= 23) {
            s.setOffscreenPreRaster(true);
        }
        if (Build.VERSION.SDK_INT >= 26) {
            s.setSafeBrowsingEnabled(false);
            webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        }

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(webView, true);

        WebView.setWebContentsDebuggingEnabled(true);

        // Prevent Macro Deck's app-shell Service Worker from caching index.html and
        // bypassing our swipe-navigation bridge injection.
        if (Build.VERSION.SDK_INT >= 24) {
            try {
                ServiceWorkerController.getInstance().setServiceWorkerClient(new ServiceWorkerClient() {
                    @Override
                    public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
                        return interceptForBridge(request);
                    }
                });
            } catch (Exception e) {
                Log.w(LOG_TAG, "ServiceWorkerClient setup failed: " + e.getMessage());
            }
        }

        webView.setOnLongClickListener(v -> true);
        webView.setHapticFeedbackEnabled(true);
        webView.addJavascriptInterface(new NavAndroidBridge(), "AndroidBridge");
        // Ensure stale service worker cache from v1.0 does not shadow injected index.html
        if (!prefs.getBoolean("sw_reset_v3", false)) {
            webView.clearCache(true);
            prefs.edit().putBoolean("sw_reset_v3", true).apply();
        }

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage consoleMessage) {
                if (consoleMessage != null && consoleMessage.message() != null) {
                    String msg = consoleMessage.message();
                    if (msg.contains("[md-nav]") || consoleMessage.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                        Log.d(LOG_TAG, "[" + consoleMessage.messageLevel() + "] " + msg);
                    }
                }
                return super.onConsoleMessage(consoleMessage);
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton("OK", (d, w) -> result.confirm())
                        .setOnCancelListener(d -> result.cancel())
                        .show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setMessage(message)
                        .setPositiveButton("OK", (d, w) -> result.confirm())
                        .setNegativeButton("Cancel", (d, w) -> result.cancel())
                        .setOnCancelListener(d -> result.cancel())
                        .show();
                return true;
            }
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                WebResourceResponse custom = interceptForBridge(request);
                if (custom != null) return custom;
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
                currentLoadFailed = false;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (!currentLoadFailed) {
                    deckLoadedOnce = true;
                    autoRetryAttempt = 0;
                    cancelPendingRetry();
                    showDeck();
                    ensureBridgeActive();
                }
                CookieManager.getInstance().flush();
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request != null && request.isForMainFrame()) {
                    currentLoadFailed = true;
                    String desc = (error != null && error.getDescription() != null)
                            ? error.getDescription().toString()
                            : "Connection failed";
                    // In Auto mode, try failing over (e.g. USB <-> Wi-Fi) before showing error overlay
                    if ("auto".equals(selectedMode) && autoRetryAttempt == 0) {
                        autoRetryAttempt = 1;
                        connectSmart();
                        return;
                    }
                    showError("Connection lost (" + activeTransport.toUpperCase() + ")",
                            "Target: " + activeUrl + "\n" + desc);
                    scheduleWakeRetry();
                }
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                String expectedHost = activeHost;
                try {
                    Uri uri = Uri.parse(error.getUrl());
                    if (uri.getHost() != null && !uri.getHost().isEmpty()) {
                        expectedHost = uri.getHost();
                    }
                } catch (Exception ignored) {
                }

                if (pinnedCaCert != null &&
                        MacroDeckClient.verifySslCertAgainstPinnedCa(error.getCertificate(), pinnedCaCert, expectedHost)) {
                    handler.proceed();
                } else {
                    handler.cancel();
                    currentLoadFailed = true;
                    showError("HTTPS certificate not trusted",
                            "Macro Deck uses a local CA certificate.\nOpen Connection Settings and tap \"Trust PC CA\" to verify and pin it, or disable HTTPS to use port " + getHttpPort() + ".");
                }
            }
        });
    }

    private void setupListeners() {
        modeAuto.setOnClickListener(v -> { selectedMode = "auto"; updateModeUi(); savePrefs(); });
        modeUsb.setOnClickListener(v -> { selectedMode = "usb"; updateModeUi(); savePrefs(); });
        modeWifi.setOnClickListener(v -> { selectedMode = "wifi"; updateModeUi(); savePrefs(); });

        orientAuto.setOnClickListener(v -> { selectedOrientation = "auto"; updateOrientationUi(); savePrefs(); applyDisplayOptions(); });
        orientLandscape.setOnClickListener(v -> { selectedOrientation = "landscape"; updateOrientationUi(); savePrefs(); applyDisplayOptions(); });
        orientPortrait.setOnClickListener(v -> { selectedOrientation = "portrait"; updateOrientationUi(); savePrefs(); applyDisplayOptions(); });

        switchKeepAwake.setOnCheckedChangeListener((b, c) -> { savePrefs(); applyDisplayOptions(); });
        switchFullscreen.setOnCheckedChangeListener((b, c) -> { savePrefs(); applyDisplayOptions(); });
        switchFab.setOnCheckedChangeListener((b, c) -> { savePrefs(); applyDisplayOptions(); });
        switchAutoConnect.setOnCheckedChangeListener((b, c) -> savePrefs());
        switchHttps.setOnCheckedChangeListener((b, c) -> savePrefs());

        btnTrustCa.setOnClickListener(v -> fetchAndConfirmCa());
        btnTest.setOnClickListener(v -> runConnectionTest());
        btnConnect.setOnClickListener(v -> { savePrefs(); autoRetryAttempt = 0; cancelPendingRetry(); connectSmart(); });

        findViewById(R.id.btn_error_retry).setOnClickListener(v -> { autoRetryAttempt = 0; cancelPendingRetry(); connectSmart(); });
        findViewById(R.id.btn_error_settings).setOnClickListener(v -> showSetup());
        btnErrorSwitch.setOnClickListener(v -> {
            if ("usb".equals(activeTransport)) {
                connectDirect("wifi", getWifiHost());
            } else {
                connectDirect("usb", USB_HOST);
            }
        });

        fabMenu.setOnTouchListener((v, event) -> {
            switch (event.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    fabDownRawX = event.getRawX();
                    fabDownRawY = event.getRawY();
                    fabStartX = v.getX();
                    fabStartY = v.getY();
                    fabDragged = false;
                    return true;
                case MotionEvent.ACTION_MOVE:
                    float dx = event.getRawX() - fabDownRawX;
                    float dy = event.getRawY() - fabDownRawY;
                    if (Math.abs(dx) > 12 || Math.abs(dy) > 12) {
                        fabDragged = true;
                        View parent = (View) v.getParent();
                        float nx = Math.max(0, Math.min(parent.getWidth() - v.getWidth(), fabStartX + dx));
                        float ny = Math.max(0, Math.min(parent.getHeight() - v.getHeight(), fabStartY + dy));
                        v.setX(nx);
                        v.setY(ny);
                    }
                    return true;
                case MotionEvent.ACTION_UP:
                    if (!fabDragged) {
                        showQuickMenu();
                    }
                    return true;
            }
            return false;
        });
    }

    private void updateModeUi() {
        setSeg(modeAuto, "auto".equals(selectedMode));
        setSeg(modeUsb, "usb".equals(selectedMode));
        setSeg(modeWifi, "wifi".equals(selectedMode));
        if ("usb".equals(selectedMode)) {
            modeHint.setText("Connects to 127.0.0.1 over USB debugging (adb reverse tcp:8193 tcp:8193).");
        } else if ("wifi".equals(selectedMode)) {
            modeHint.setText("Connects directly to your PC over local Wi-Fi using the IP address below.");
        } else {
            modeHint.setText("Tries USB (127.0.0.1 via adb reverse) first, then falls back to your PC Wi-Fi IP.");
        }
    }

    private void updateOrientationUi() {
        setSeg(orientAuto, "auto".equals(selectedOrientation));
        setSeg(orientLandscape, "landscape".equals(selectedOrientation));
        setSeg(orientPortrait, "portrait".equals(selectedOrientation));
    }

    private void setSeg(TextView tv, boolean active) {
        tv.setBackgroundResource(active ? R.drawable.bg_seg_active : R.drawable.bg_seg_inactive);
        tv.setTextColor(getColor(active ? R.color.text_primary : R.color.text_secondary));
    }

    private void updateCaStatusUi() {
        String fp = prefs.getString(KEY_PINNED_CA_FP, null);
        String subject = prefs.getString(KEY_PINNED_CA_SUBJECT, null);
        if (pinnedCaCert != null && fp != null) {
            String shortFp = fp.length() > 16 ? fp.substring(0, 16) + "…" : fp;
            caStatus.setText("Pinned: " + (subject != null ? subject : "Macro Deck CA") + " (" + shortFp + ")");
            caStatus.setTextColor(getColor(R.color.status_ok));
            btnTrustCa.setText("Re-verify");
        } else {
            caStatus.setText("No PC CA pinned yet (required for HTTPS)");
            caStatus.setTextColor(getColor(R.color.text_secondary));
            btnTrustCa.setText("Trust PC CA");
        }
    }

    private void setStatus(String text, int colorRes) {
        statusText.setText(text);
        statusText.setTextColor(getColor(colorRes));
    }

    private void runConnectionTest() {
        final String wifiHost = getWifiHost();
        final int httpPort = getHttpPort();
        setStatus("Checking USB (127.0.0.1:" + httpPort + ") and Wi-Fi (" + wifiHost + ":" + httpPort + ")…", R.color.status_warn);
        btnTest.setEnabled(false);

        executor.execute(() -> {
            MacroDeckClient.ProbeResult usb = MacroDeckClient.probeHttp(USB_HOST, httpPort, "USB", 1500);
            MacroDeckClient.ProbeResult wifi = MacroDeckClient.probeHttp(wifiHost, httpPort, "Wi-Fi", 2500);

            StringBuilder sb = new StringBuilder();
            if (usb.reachable) {
                sb.append("USB: OK — ").append(usb.instanceName).append(" (v").append(usb.version).append(")\n");
            } else {
                sb.append("USB: Not reachable (enable adb reverse tcp:").append(httpPort).append(" tcp:").append(httpPort).append(")\n");
            }
            if (wifi.reachable) {
                sb.append("Wi-Fi: OK — ").append(wifi.instanceName).append(" (v").append(wifi.version).append(")");
            } else {
                sb.append("Wi-Fi: Not reachable (").append(wifi.error).append(")");
            }

            final int color = (usb.reachable || wifi.reachable) ? R.color.status_ok : R.color.status_err;
            final String msg = sb.toString();
            mainHandler.post(() -> {
                btnTest.setEnabled(true);
                setStatus(msg, color);
            });
        });
    }

    private void fetchAndConfirmCa() {
        final String wifiHost = getWifiHost();
        final int httpPort = getHttpPort();
        final String mode = selectedMode;
        setStatus("Fetching Macro Deck Local CA certificate…", R.color.status_warn);
        btnTrustCa.setEnabled(false);

        executor.execute(() -> {
            try {
                MacroDeckClient.ProbeResult probe = null;
                String targetHost = null;
                if (!"wifi".equals(mode)) {
                    MacroDeckClient.ProbeResult u = MacroDeckClient.probeHttp(USB_HOST, httpPort, "USB", 1500);
                    if (u.reachable) { probe = u; targetHost = USB_HOST; }
                }
                if (probe == null && !"usb".equals(mode)) {
                    MacroDeckClient.ProbeResult w = MacroDeckClient.probeHttp(wifiHost, httpPort, "Wi-Fi", 2500);
                    if (w.reachable) { probe = w; targetHost = wifiHost; }
                }
                if (probe == null) {
                    throw new Exception("Could not reach Macro Deck on port " + httpPort + " to fetch CA certificate.");
                }

                MacroDeckClient.CaCertInfo ca = MacroDeckClient.downloadCaCert(targetHost, httpPort, probe.caDownloadPath);
                final String expectedFp = probe.caFingerprint;
                final boolean matchesMetadata = expectedFp == null || expectedFp.equalsIgnoreCase(ca.fingerprintSha256);

                mainHandler.post(() -> {
                    btnTrustCa.setEnabled(true);
                    String body = "Subject:\n" + ca.subject
                            + "\n\nSHA-256 Fingerprint:\n" + MacroDeckClient.formatFingerprint(ca.fingerprintSha256)
                            + (matchesMetadata ? "\n\nMatches /api/device-setup metadata." : "\n\nWARNING: Fingerprint does not match /api/device-setup!");

                    new AlertDialog.Builder(MainActivity.this)
                            .setTitle("Pin Macro Deck Local CA?")
                            .setMessage(body)
                            .setPositiveButton("Trust & Pin", (d, w) -> {
                                try {
                                    pinnedCaCert = MacroDeckClient.parseCertificate(ca.derBytes);
                                    prefs.edit()
                                            .putString(KEY_PINNED_CA_B64, MacroDeckClient.encodeBase64Cert(ca.derBytes))
                                            .putString(KEY_PINNED_CA_FP, ca.fingerprintSha256)
                                            .putString(KEY_PINNED_CA_SUBJECT, ca.subject)
                                            .apply();
                                    updateCaStatusUi();
                                    switchHttps.setChecked(true);
                                    savePrefs();
                                    setStatus("Pinned Macro Deck CA. HTTPS enabled.", R.color.status_ok);
                                } catch (Exception e) {
                                    setStatus("Failed to save CA: " + e.getMessage(), R.color.status_err);
                                }
                            })
                            .setNegativeButton("Cancel", (d, w) -> setStatus("CA pinning cancelled.", R.color.text_secondary))
                            .show();
                });
            } catch (Exception e) {
                mainHandler.post(() -> {
                    btnTrustCa.setEnabled(true);
                    setStatus("CA fetch failed: " + e.getMessage(), R.color.status_err);
                });
            }
        });
    }

    private void connectSmart() {
        final String mode = selectedMode;
        final String wifiHost = getWifiHost();
        final int httpPort = getHttpPort();
        final int httpsPort = getHttpsPort();
        final boolean useHttps = switchHttps.isChecked();

        if (useHttps && pinnedCaCert == null) {
            showSetup();
            setStatus("Tap \"Trust PC CA\" first to enable HTTPS, or turn off HTTPS to use port " + httpPort + ".", R.color.status_warn);
            return;
        }

        if ("usb".equals(mode)) {
            connectDirect("usb", USB_HOST);
            return;
        }
        if ("wifi".equals(mode)) {
            connectDirect("wifi", wifiHost);
            return;
        }

        // Auto mode: probe USB first, fall back to Wi-Fi
        if (isProbing) return;
        isProbing = true;
        setStatus("Detecting Macro Deck over USB / Wi-Fi…", R.color.status_warn);
        btnConnect.setEnabled(false);

        executor.execute(() -> {
            try {
                MacroDeckClient.ProbeResult usb = MacroDeckClient.probeHttp(USB_HOST, httpPort, "USB", 1200);
                if (usb.reachable) {
                    mainHandler.post(() -> {
                        isProbing = false;
                        btnConnect.setEnabled(true);
                        autoRetryAttempt = 0;
                        cancelPendingRetry();
                        connectDirect("usb", USB_HOST);
                    });
                    return;
                }
                MacroDeckClient.ProbeResult wifi = MacroDeckClient.probeHttp(wifiHost, httpPort, "Wi-Fi", 2500);
                if (wifi.reachable) {
                    mainHandler.post(() -> {
                        isProbing = false;
                        btnConnect.setEnabled(true);
                        autoRetryAttempt = 0;
                        cancelPendingRetry();
                        connectDirect("wifi", wifiHost);
                    });
                    return;
                }
                mainHandler.post(() -> {
                    isProbing = false;
                    btnConnect.setEnabled(true);
                    String msg = "USB (" + USB_HOST + ":" + httpPort + ") and Wi-Fi (" + wifiHost + ":" + httpPort + ") are both unreachable.\n\n"
                            + "• For USB: plug in cable, enable USB debugging, and run connect-usb.bat (or keep Macro Deck PC open).\n"
                            + "• For Wi-Fi: ensure phone & PC share the same network and check the IP & Windows Firewall.";
                    setStatus("No connection found. Retrying…", R.color.status_err);
                    showError("Could not reach Macro Deck", msg);
                    scheduleWakeRetry();
                });
            } catch (Exception e) {
                mainHandler.post(() -> {
                    isProbing = false;
                    btnConnect.setEnabled(true);
                });
            }
        });
    }

    private void connectDirect(String transport, String host) {
        String prevUrl = activeUrl;
        activeTransport = transport;
        activeHost = host;
        boolean useHttps = switchHttps.isChecked() && pinnedCaCert != null;
        int port = useHttps ? getHttpsPort() : getHttpPort();
        activeUrl = (useHttps ? "https://" : "http://") + host + ":" + port + "/";

        fabMenu.setText("usb".equals(transport) ? "USB" : "WI-FI");
        // If already loaded on this exact URL without an error, just reveal the deck & refresh state
        if (deckLoadedOnce && !currentLoadFailed && activeUrl.equals(prevUrl)
                && webView.getUrl() != null && webView.getUrl().startsWith(activeUrl)) {
            showDeck();
            webView.evaluateJavascript("window.__mdNav && window.__mdNav.refresh && window.__mdNav.refresh();", null);
            return;
        }
        currentLoadFailed = false;
        showDeck();
        webView.loadUrl(activeUrl);
    }

    private void showSetup() {
        cancelPendingRetry();
        setupPanel.setVisibility(View.VISIBLE);
        errorPanel.setVisibility(View.GONE);
        fabMenu.setVisibility(View.GONE);
    }

    private void showDeck() {
        setupPanel.setVisibility(View.GONE);
        errorPanel.setVisibility(View.GONE);
        webView.setVisibility(View.VISIBLE);
        fabMenu.setVisibility(switchFab.isChecked() ? View.VISIBLE : View.GONE);
        applyDisplayOptions();
    }

    private void showError(String title, String message) {
        setupPanel.setVisibility(View.GONE);
        errorPanel.setVisibility(View.VISIBLE);
        fabMenu.setVisibility(View.GONE);
        errorTitle.setText(title);
        errorMessage.setText(message);
        btnErrorSwitch.setText("usb".equals(activeTransport)
                ? "Switch to Wi-Fi (" + getWifiHost() + ")"
                : "Switch to USB (127.0.0.1)");
    }

    private void showQuickMenu() {
        String switchLabel = "usb".equals(activeTransport)
                ? "Switch to Wi-Fi (" + getWifiHost() + ")"
                : "Switch to USB (127.0.0.1)";
        String fsLabel = switchFullscreen.isChecked() ? "Exit Fullscreen" : "Enter Fullscreen";
        String fabLabel = switchFab.isChecked() ? "Hide MENU Button (use Back)" : "Show MENU Button";

        String[] items = new String[]{
                "Switch Page / Profile…",
                "Next Page  →",
                "←  Previous Page",
                "Reload Deck (" + activeTransport.toUpperCase() + ")",
                switchLabel,
                "Auto-Detect (USB → Wi-Fi)",
                fsLabel,
                fabLabel,
                "Connection Settings"
        };

        new AlertDialog.Builder(this)
                .setTitle("Macro Deck • " + activeHost)
                .setItems(items, (dialog, which) -> {
                    switch (which) {
                        case 0:
                            showPageSwitcher();
                            break;
                        case 1:
                            webView.evaluateJavascript("window.__mdNav && window.__mdNav.nextPage();", null);
                            break;
                        case 2:
                            webView.evaluateJavascript("window.__mdNav && window.__mdNav.prevPage();", null);
                            break;
                        case 3:
                            if (activeUrl != null) {
                                currentLoadFailed = false;
                                webView.reload();
                            } else {
                                connectSmart();
                            }
                            break;
                        case 4:
                            if ("usb".equals(activeTransport)) {
                                connectDirect("wifi", getWifiHost());
                            } else {
                                connectDirect("usb", USB_HOST);
                            }
                            break;
                        case 5:
                            selectedMode = "auto";
                            updateModeUi();
                            savePrefs();
                            connectSmart();
                            break;
                        case 6:
                            switchFullscreen.setChecked(!switchFullscreen.isChecked());
                            savePrefs();
                            applyDisplayOptions();
                            break;
                        case 7:
                            switchFab.setChecked(!switchFab.isChecked());
                            savePrefs();
                            applyDisplayOptions();
                            if (!switchFab.isChecked()) {
                                Toast.makeText(this, "Press the Android Back button to open this menu.", Toast.LENGTH_LONG).show();
                            }
                            break;
                        case 8:
                            showSetup();
                            break;
                    }
                })
                .show();
    }

    private void showPageSwitcher() {
        webView.evaluateJavascript(
                "(function(){ return window.__mdNav ? window.__mdNav.getStateJson() : ''; })()",
                value -> {
                    String json = latestNavStateJson;
                    if (value != null && value.length() > 2 && !"null".equals(value)) {
                        try {
                            json = new JSONObject("{\"v\":" + value + "}").optString("v", json);
                        } catch (Exception ignored) {
                        }
                    }
                    if (json == null || json.isEmpty()) {
                        Toast.makeText(this, "Loading pages… sign in first if prompted.", Toast.LENGTH_SHORT).show();
                        return;
                    }
                    try {
                        JSONObject state = new JSONObject(json);
                        String activePid = state.optString("activeProfileId", "");
                        String activeFid = state.optString("activeFolderId", "");
                        JSONArray profiles = state.optJSONArray("profiles");
                        JSONObject fbp = state.optJSONObject("foldersByProfile");

                        final List<String> labels = new ArrayList<>();
                        final List<String> jsActions = new ArrayList<>();

                        if (profiles != null) {
                            for (int i = 0; i < profiles.length(); i++) {
                                JSONObject p = profiles.getJSONObject(i);
                                String pid = p.optString("id");
                                String pname = p.optString("name", "Profile");
                                boolean isActiveProfile = pid.equals(activePid);
                                JSONArray pFolders = fbp != null ? fbp.optJSONArray(pid) : null;

                                if (pFolders != null && pFolders.length() > 0) {
                                    for (int j = 0; j < pFolders.length(); j++) {
                                        JSONObject f = pFolders.getJSONObject(j);
                                        String fid = f.optString("id");
                                        String fname = f.optString("name", "Folder");
                                        boolean current = isActiveProfile && fid.equals(activeFid);
                                        String prefix = current ? "● " : "   ";
                                        String label = (profiles.length() > 1 ? (pname + " / ") : "") + fname;
                                        labels.add(prefix + label);
                                        jsActions.add("window.__mdNav && window.__mdNav.goToFolder("
                                                + JSONObject.quote(fid) + "," + JSONObject.quote(pid) + ");");
                                    }
                                } else {
                                    String prefix = isActiveProfile ? "● " : "   ";
                                    labels.add(prefix + pname);
                                    jsActions.add("window.__mdNav && window.__mdNav.goToProfile("
                                            + JSONObject.quote(pid) + ");");
                                }
                            }
                        }

                        if (labels.isEmpty()) {
                            Toast.makeText(this, "No profiles or folders found yet.", Toast.LENGTH_SHORT).show();
                            return;
                        }

                        new AlertDialog.Builder(this)
                                .setTitle("Switch Page / Profile")
                                .setItems(labels.toArray(new String[0]), (d, which) ->
                                        webView.evaluateJavascript(jsActions.get(which), null))
                                .setNegativeButton("Close", null)
                                .show();
                    } catch (Exception e) {
                        Toast.makeText(this, "Could not list pages: " + e.getMessage(), Toast.LENGTH_SHORT).show();
                    }
                });
    }

    private WebResourceResponse interceptForBridge(WebResourceRequest request) {
        try {
            if (request == null || !"GET".equalsIgnoreCase(request.getMethod())) return null;
            Uri uri = request.getUrl();
            if (uri == null) return null;
            String host = uri.getHost();
            String path = uri.getPath();
            if (host == null || !host.equalsIgnoreCase(activeHost)) return null;

            // Neutralize Macro Deck's app-shell service worker so it never serves a cached
            // un-injected index.html.
            if (path != null && path.endsWith("/macro-deck-worker.js")) {
                Log.d(LOG_TAG, "Neutralized service worker request: " + uri);
                ByteArrayInputStream swBis = new ByteArrayInputStream(SW_KILL_SCRIPT.getBytes(StandardCharsets.UTF_8));
                java.util.Map<String, String> headers = new java.util.HashMap<>();
                headers.put("Cache-Control", "no-store, no-cache, must-revalidate");
                return new WebResourceResponse("application/javascript", "utf-8", 200, "OK", headers, swBis);
            }

            boolean isRootDoc = path == null || path.isEmpty() || "/".equals(path) || "/index.html".equalsIgnoreCase(path);
            if (request.isForMainFrame() && isRootDoc && navBridgeScript != null && !navBridgeScript.isEmpty()) {
                String injected = MacroDeckClient.fetchHtmlWithInjectedScript(
                        uri.toString(), pinnedCaCert, navBridgeScript, 4000);
                if (injected != null) {
                    Log.d(LOG_TAG, "Injected nav bridge into " + uri);
                    ByteArrayInputStream bis = new ByteArrayInputStream(injected.getBytes(StandardCharsets.UTF_8));
                    java.util.Map<String, String> headers = new java.util.HashMap<>();
                    headers.put("Cache-Control", "no-store, no-cache, must-revalidate");
                    return new WebResourceResponse("text/html", "utf-8", 200, "OK", headers, bis);
                }
            }

            // Serve versioned Macro Deck icons/resources straight from RAM/disk cache (0 ms repeat load).
            if (path != null && path.startsWith("/api/ui/resources/")) {
                return serveCachedIcon(uri, request.getRequestHeaders());
            }
        } catch (Exception e) {
            Log.w(LOG_TAG, "interceptForBridge failed: " + e.getMessage());
        }
        return null;
    }

    private WebResourceResponse serveCachedIcon(Uri uri, java.util.Map<String, String> reqHeaders) {
        String key = uri.getEncodedPath() + (uri.getEncodedQuery() != null ? "?" + uri.getEncodedQuery() : "");
        MacroDeckClient.CachedResource cached = iconMemoryCache.get(key);
        if (cached != null) {
            return buildImmutableResourceResponse(cached);
        }

        // Only persist to disk when URL carries a content hash (v=...) so replaced icons never go stale.
        boolean isVersioned = uri.getQueryParameter("v") != null && !uri.getQueryParameter("v").isEmpty();
        String diskKey = isVersioned ? hashKey(key) : null;
        if (diskKey != null && iconDiskCacheDir != null) {
            File dataFile = new File(iconDiskCacheDir, diskKey + ".bin");
            File mimeFile = new File(iconDiskCacheDir, diskKey + ".mime");
            if (dataFile.exists() && mimeFile.exists()) {
                try {
                    byte[] bytes = readAllBytes(dataFile);
                    String mime = new String(readAllBytes(mimeFile), StandardCharsets.UTF_8).trim();
                    if (bytes.length > 0 && !mime.isEmpty()) {
                        cached = new MacroDeckClient.CachedResource(bytes, mime);
                        iconMemoryCache.put(key, cached);
                        return buildImmutableResourceResponse(cached);
                    }
                } catch (Exception ignored) {
                }
            }
        }

        try {
            java.util.Map<String, String> headers = new java.util.HashMap<>();
            if (reqHeaders != null) headers.putAll(reqHeaders);
            String cookie = CookieManager.getInstance().getCookie(uri.toString());
            if (cookie != null && !cookie.isEmpty() && !headers.containsKey("Cookie")) {
                headers.put("Cookie", cookie);
            }
            MacroDeckClient.CachedResource fetched = MacroDeckClient.fetchResource(
                    uri.toString(), pinnedCaCert, headers, 5000);
            if (fetched != null && fetched.bytes.length > 0) {
                iconMemoryCache.put(key, fetched);
                if (diskKey != null && iconDiskCacheDir != null && fetched.bytes.length <= 2 * 1024 * 1024) {
                    try {
                        writeAllBytes(new File(iconDiskCacheDir, diskKey + ".bin"), fetched.bytes);
                        writeAllBytes(new File(iconDiskCacheDir, diskKey + ".mime"), fetched.mimeType.getBytes(StandardCharsets.UTF_8));
                    } catch (Exception ignored) {
                    }
                }
                return buildImmutableResourceResponse(fetched);
            }
        } catch (Exception ignored) {
        }
        return null;
    }

    private WebResourceResponse buildImmutableResourceResponse(MacroDeckClient.CachedResource res) {
        java.util.Map<String, String> headers = new java.util.HashMap<>();
        headers.put("Cache-Control", "public, max-age=31536000, immutable");
        headers.put("Access-Control-Allow-Origin", "*");
        return new WebResourceResponse(res.mimeType, null, 200, "OK", headers, new ByteArrayInputStream(res.bytes));
    }

    private static String hashKey(String input) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] d = md.digest(input.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(32);
            for (int i = 0; i < 16; i++) {
                sb.append(String.format(Locale.US, "%02x", d[i]));
            }
            return sb.toString();
        } catch (Exception e) {
            return null;
        }
    }

    private static byte[] readAllBytes(File file) throws Exception {
        FileInputStream fis = new FileInputStream(file);
        ByteArrayOutputStream bos = new ByteArrayOutputStream((int) file.length());
        byte[] buf = new byte[4096];
        int n;
        while ((n = fis.read(buf)) != -1) bos.write(buf, 0, n);
        fis.close();
        return bos.toByteArray();
    }

    private static void writeAllBytes(File file, byte[] bytes) throws Exception {
        FileOutputStream fos = new FileOutputStream(file);
        fos.write(bytes);
        fos.close();
    }

    private void ensureBridgeActive() {
        webView.evaluateJavascript("!!window.__mdNavInstalled", value -> {
            Log.d(LOG_TAG, "bridge installed check: " + value);
            if (!"true".equals(value) && !bridgeReloadAttempted) {
                bridgeReloadAttempted = true;
                String cleanupJs =
                        "(function(){"
                      + "var jobs=[];"
                      + "if(navigator.serviceWorker&&navigator.serviceWorker.getRegistrations){"
                      + "jobs.push(navigator.serviceWorker.getRegistrations().then(function(rs){"
                      + "return Promise.all(rs.map(function(r){return r.unregister();}));}).catch(function(){}));}"
                      + "if(window.caches&&window.caches.keys){"
                      + "jobs.push(window.caches.keys().then(function(ks){"
                      + "return Promise.all(ks.map(function(k){return caches.delete(k);}));}).catch(function(){}));}"
                      + "return Promise.all(jobs).then(function(){return 'done';});"
                      + "})()";
                webView.evaluateJavascript(cleanupJs, r -> {
                    Log.d(LOG_TAG, "Cleared stale SW/caches; reloading once to inject bridge");
                    mainHandler.postDelayed(() -> {
                        if (activeUrl != null) {
                            webView.clearCache(true);
                            webView.loadUrl(activeUrl);
                        }
                    }, 350);
                });
            }
        });
    }

    private String loadNavBridgeScript() {
        try {
            InputStream is = getResources().openRawResource(R.raw.md_nav_bridge);
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = is.read(buf)) != -1) {
                bos.write(buf, 0, n);
            }
            is.close();
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "";
        }
    }

    private class NavAndroidBridge {
        @JavascriptInterface
        public void onStateChanged(String json) {
            latestNavStateJson = json;
            mainHandler.post(() -> {
                if (errorPanel != null && errorPanel.getVisibility() == View.VISIBLE) {
                    currentLoadFailed = false;
                    autoRetryAttempt = 0;
                    cancelPendingRetry();
                    showDeck();
                }
            });
        }

        @JavascriptInterface
        public void openPageSwitcher() {
            mainHandler.post(MainActivity.this::showPageSwitcher);
        }
    }

    private void applyDisplayOptions() {
        // Keep screen awake
        if (switchKeepAwake.isChecked()) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        } else {
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        }

        // Orientation
        if ("landscape".equals(selectedOrientation)) {
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
        } else if ("portrait".equals(selectedOrientation)) {
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT);
        } else {
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
        }

        // Floating button
        if (setupPanel.getVisibility() != View.VISIBLE && errorPanel.getVisibility() != View.VISIBLE) {
            fabMenu.setVisibility(switchFab.isChecked() ? View.VISIBLE : View.GONE);
        }

        // Fullscreen immersive mode
        if (switchFullscreen.isChecked()) {
            if (Build.VERSION.SDK_INT >= 30) {
                WindowInsetsController c = getWindow().getInsetsController();
                if (c != null) {
                    c.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                    c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                }
            } else {
                getWindow().getDecorView().setSystemUiVisibility(
                        View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                                | View.SYSTEM_UI_FLAG_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                );
            }
        } else {
            if (Build.VERSION.SDK_INT >= 30) {
                WindowInsetsController c = getWindow().getInsetsController();
                if (c != null) {
                    c.show(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                }
            } else {
                getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
            }
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && switchFullscreen != null && switchFullscreen.isChecked()) {
            applyDisplayOptions();
        }
    }

    @Override
    public void onBackPressed() {
        if (setupPanel.getVisibility() == View.VISIBLE) {
            if (deckLoadedOnce) {
                showDeck();
            } else {
                super.onBackPressed();
            }
            return;
        }
        if (errorPanel.getVisibility() == View.VISIBLE) {
            showSetup();
            return;
        }
        if (webView.canGoBack()) {
            webView.goBack();
        } else {
            showQuickMenu();
        }
    }

    private void cancelPendingRetry() {
        if (pendingRetryRunnable != null) {
            mainHandler.removeCallbacks(pendingRetryRunnable);
            pendingRetryRunnable = null;
        }
    }

    private void scheduleWakeRetry() {
        if (!isResumed || setupPanel.getVisibility() == View.VISIBLE) return;
        cancelPendingRetry();
        final long[] delaysMs = {1500L, 2500L, 4000L, 5000L};
        long delay = delaysMs[Math.min(autoRetryAttempt, delaysMs.length - 1)];
        autoRetryAttempt++;
        pendingRetryRunnable = () -> {
            pendingRetryRunnable = null;
            if (isResumed && errorPanel.getVisibility() == View.VISIBLE) {
                Log.d(LOG_TAG, "Auto-retrying connection (attempt " + autoRetryAttempt + ")");
                connectSmart();
            }
        };
        mainHandler.postDelayed(pendingRetryRunnable, delay);
    }

    private void registerNetworkCallback() {
        if (networkCallback != null) return;
        try {
            connectivityManager = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (connectivityManager == null) return;
            NetworkRequest req = new NetworkRequest.Builder()
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .build();
            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    mainHandler.post(() -> {
                        if (isResumed && errorPanel.getVisibility() == View.VISIBLE) {
                            Log.d(LOG_TAG, "Network available after wake; reconnecting");
                            autoRetryAttempt = 0;
                            cancelPendingRetry();
                            connectSmart();
                        }
                    });
                }
            };
            connectivityManager.registerNetworkCallback(req, networkCallback);
        } catch (Exception e) {
            Log.w(LOG_TAG, "NetworkCallback registration failed: " + e.getMessage());
        }
    }

    private void unregisterNetworkCallback() {
        if (connectivityManager != null && networkCallback != null) {
            try {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            } catch (Exception ignored) {
            }
            networkCallback = null;
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        isResumed = true;
        if (webView != null) {
            webView.onResume();
        }
        registerNetworkCallback();

        if (setupPanel.getVisibility() == View.VISIBLE) return;

        if (errorPanel.getVisibility() == View.VISIBLE || currentLoadFailed) {
            Log.d(LOG_TAG, "Resumed on error state; reconnecting");
            autoRetryAttempt = 0;
            cancelPendingRetry();
            connectSmart();
            return;
        }

        // Verify current transport is still reachable after sleep; give USB/Wi-Fi a brief grace period before failing over
        if (deckLoadedOnce && activeUrl != null && !isProbing) {
            final String hostToCheck = activeHost;
            final int portToCheck = getHttpPort();
            final String transport = activeTransport;
            executor.execute(() -> {
                MacroDeckClient.ProbeResult probe = MacroDeckClient.probeHttp(hostToCheck, portToCheck, transport, 1200);
                if (!probe.reachable) {
                    try { Thread.sleep(900); } catch (InterruptedException ignored) {}
                    probe = MacroDeckClient.probeHttp(hostToCheck, portToCheck, transport, 1200);
                }
                final boolean ok = probe.reachable;
                mainHandler.post(() -> {
                    if (!isResumed || setupPanel.getVisibility() == View.VISIBLE) return;
                    if (!ok) {
                        Log.d(LOG_TAG, "Active transport unreachable after sleep; reconnecting");
                        autoRetryAttempt = 0;
                        connectSmart();
                    } else {
                        if (errorPanel.getVisibility() == View.VISIBLE) {
                            showDeck();
                        }
                        if (webView != null) {
                            webView.evaluateJavascript("window.__mdNav && window.__mdNav.refresh && window.__mdNav.refresh();", null);
                        }
                    }
                });
            });
        }
    }

    @Override
    protected void onPause() {
        isResumed = false;
        cancelPendingRetry();
        unregisterNetworkCallback();
        if (webView != null) {
            webView.onPause();
        }
        super.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onDestroy() {
        executor.shutdownNow();
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
