package com.webagentmanager.android;

import android.content.Context;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

import org.json.JSONObject;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

// 서버에서 시킬 일을 받아 휴대폰에서 하고 답을 보낸다(#372).
// 앱이 서버로 걸어 기다리는 방식이라 화면이 꺼져 있거나 다른 앱을 쓰는 동안에도 된다.
// 배터리를 쓰지 않게 평소에는 걸지 않고, 서버가 FCM으로 깨우면 걸어서 쓰는 동안과 끝난 뒤 잠시만 잇는다.
final class PhoneLink {
    private static final String TAG = "PhoneLink";
    // 서버가 한 번에 25초까지 붙들고 있으므로 그보다 길게 기다린다.
    private static final int READ_TIMEOUT_MS = 45_000;
    // 마지막 일을 한 뒤 이만큼은 이어 둔다. 서버가 자리를 비우는 시간과 같다.
    static final long IDLE_MS = 90_000;
    private static final long RETRY_MS = 3_000;

    private static final ExecutorService REGISTER = Executors.newSingleThreadExecutor();

    private final PhoneControlService service;
    private volatile boolean closed;
    private volatile boolean keep;
    private volatile long until;
    private Thread thread;

    PhoneLink(PhoneControlService service) { this.service = service; }

    // 켜져 있는지와 깨울 때 쓸 번호를 서버에 알린다. 서버가 깨울 수 없다고 하면 화면이 켜진 동안 이어 둔다.
    // 등록하지 않은 기기이거나 옛 서버면 거절되며, 그때는 앱 설정의 안내로 충분하므로 조용히 둔다.
    static void register(Context context, boolean enabled) {
        Context app = context.getApplicationContext();
        REGISTER.execute(() -> {
            try {
                AuthenticatedApiClient.Session session = AuthenticatedApiClient.current(app);
                boolean pushReady = session.baseUrl.equals(ServerConfig.preferences(app).getString("registered_fcm_server", ""));
                JSONObject body = new JSONObject();
                body.put("enabled", enabled);
                body.put("app", app.getPackageManager().getPackageInfo(app.getPackageName(), 0).versionCode);
                if (pushReady) body.put("pushToken", ServerConfig.preferences(app).getString("registered_fcm_token", ""));
                AuthenticatedApiClient.Response response = AuthenticatedApiClient.request(session, "/api/mobile/phone/register", "POST", body);
                PhoneControlService running = PhoneControlService.running();
                if (response.status == 200 && running != null) running.link().keep(response.json().optBoolean("keep"));
            } catch (Exception error) {
                Log.i(TAG, "휴대폰 조작 상태를 알리지 못했습니다: " + error.getClass().getSimpleName());
            }
        });
    }

    // 서버가 깨웠다. 잠시 이어 두고 시킬 일을 받는다.
    synchronized void start() {
        until = SystemClock.elapsedRealtime() + IDLE_MS;
        if (closed || thread != null) return;
        thread = new Thread(this::run, "phone-link");
        thread.start();
    }

    // 깨울 방법이 없는 서버면 화면이 켜진 동안 늘 이어 둔다.
    void keep(boolean value) {
        keep = value;
        if (value && service.screenOn()) start();
    }

    // 화면이 켜졌다.
    void screenOn() { if (keep) start(); }

    synchronized void close() {
        closed = true;
        if (thread != null) thread.interrupt();
    }

    private boolean wanted() { return !closed && (SystemClock.elapsedRealtime() < until || keep && service.screenOn()); }

    // 더 이을 까닭이 없으면 자리를 비운다. 그사이 다시 깨웠으면 이어서 한다.
    private synchronized boolean leave() {
        if (wanted()) return false;
        thread = null;
        return true;
    }

    private void run() {
        PowerManager.WakeLock awake = ((PowerManager) service.getSystemService(Context.POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "wam:phone");
        awake.setReferenceCounted(false);
        JSONObject answer = null;
        AuthenticatedApiClient.Session session = null;
        try {
            do {
                awake.acquire(READ_TIMEOUT_MS + 60_000L);
                try {
                    if (session == null) session = AuthenticatedApiClient.current(service);
                    JSONObject body = new JSONObject();
                    if (answer != null) body.put("answer", answer);
                    AuthenticatedApiClient.Response response = AuthenticatedApiClient.request(session, "/api/mobile/phone/next", "POST", body, READ_TIMEOUT_MS);
                    if (response.status == 401) throw new AuthenticatedApiClient.SignedOutException();
                    // 등록이 풀렸거나 서버가 이 기능을 모르면 더 물어도 같다.
                    if (response.status >= 400 && response.status < 500) { stop(); continue; }
                    if (response.status != 200) throw new IllegalStateException("서버 응답 " + response.status);
                    answer = null;
                    JSONObject reply = response.json();
                    keep = reply.optBoolean("keep");
                    JSONObject request = reply.optJSONObject("request");
                    if (request == null) continue;
                    answer = service.perform(request);
                    answer.put("id", request.optString("id"));
                    until = SystemClock.elapsedRealtime() + ("release".equals(request.optString("type")) ? 0 : IDLE_MS);
                } catch (AuthenticatedApiClient.SignedOutException signedOut) {
                    NotificationHelper.show(service, "휴대폰 조작", "로그인이 끝나 AI가 휴대폰을 쓸 수 없습니다. 앱을 열어 다시 로그인해 주세요.", null);
                    stop();
                } catch (Exception error) {
                    // 네트워크가 바뀌는 동안의 실패다. 한 일의 답은 버리지 않고 다시 보낸다.
                    session = null;
                    SystemClock.sleep(RETRY_MS);
                }
            } while (answer != null && !closed && SystemClock.elapsedRealtime() < until + IDLE_MS || !leave());
        } finally {
            awake.release();
        }
    }

    // 로그인이나 등록이 바뀔 때까지 더 걸지 않는다. 앱을 열면 다시 알리면서 정해진다.
    private void stop() {
        keep = false;
        until = 0;
    }
}
