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
    // 해도 되는지 물은 답이 이보다 늦으면 하지 않는다. 그사이 멈췄을 수 있다.
    private static final int VERDICT_MS = 5_000;

    private static final ExecutorService REGISTER = Executors.newSingleThreadExecutor();

    private final PhoneControlService service;
    private volatile boolean closed;
    private volatile boolean keep;
    private volatile long until;
    private Thread thread;
    private volatile AuthenticatedApiClient.Session session;
    // 마지막으로 일을 받은 서버
    private volatile String server = "";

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
        long answeredAt = 0;
        try {
            do {
                awake.acquire(READ_TIMEOUT_MS + 60_000L);
                try {
                    if (session == null || !session.isCurrent()) session = AuthenticatedApiClient.current(service);
                    // 앱의 서버를 바꿨으면 앞 서버에 줄 화면을 새 서버로 보내지 않는다.
                    if (!session.baseUrl.equals(server)) answer = null;
                    server = session.baseUrl;
                    JSONObject body = new JSONObject();
                    if (answer != null && answer.has("agoMs")) {
                        // 다시 보내는 사이에도 시간은 흘렀다. 그대로 보내면 서버가 사용자의 새 말보다 나중에 멈춘 것으로 안다.
                        long now = SystemClock.elapsedRealtime();
                        answer.put("agoMs", answer.optLong("agoMs") + now - answeredAt);
                        answeredAt = now;
                    }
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
                    answeredAt = SystemClock.elapsedRealtime();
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

    // 누르기 바로 앞에 지금 화면을 보내 해도 되는지 묻는다. 답을 받지 못했거나 늦었으면 null이다.
    JSONObject check(String id, JSONObject screen) {
        AuthenticatedApiClient.Session current = session;
        if (current == null) return null;
        long asked = SystemClock.elapsedRealtime();
        try {
            JSONObject body = new JSONObject().put("id", id);
            if (screen != null) body.put("screen", screen);
            AuthenticatedApiClient.Response response = AuthenticatedApiClient.request(current, "/api/mobile/phone/check", "POST", body, VERDICT_MS);
            if (response.status != 200 || SystemClock.elapsedRealtime() - asked > VERDICT_MS) return null;
            return response.json().optJSONObject("verdict");
        } catch (Exception error) {
            Log.i(TAG, "해도 되는지 묻지 못해 누르지 않습니다: " + error.getClass().getSimpleName());
            return null;
        }
    }

    interface Tell { boolean done(); }

    // 멈춘 것을 뒤에서 알린다. 세 번 해도 안 되면 다음 일을 받을 때 다시 알린다.
    void tellStop(Tell tell) {
        REGISTER.execute(() -> {
            for (int turn = 0; turn < 3 && !tell.done(); turn++) SystemClock.sleep(RETRY_MS);
        });
    }

    String server() { return server; }

    // 휴대폰에서 멈춘 것을 그 일을 시킨 서버에 알린다. 서버가 받았거나, 앱의 서버를 바꿔 알릴 곳이 없으면 true다.
    boolean stopped(String server, JSONObject by, long at) {
        try {
            AuthenticatedApiClient.Session current = AuthenticatedApiClient.current(service);
            if (!current.baseUrl.equals(server)) return true;
            JSONObject body = new JSONObject().put("chatId", by.optInt("chatId")).put("agoMs", SystemClock.elapsedRealtime() - at);
            if (!by.isNull("computer")) body.put("computer", by.optString("computer"));
            return AuthenticatedApiClient.request(current, "/api/mobile/phone/stopped", "POST", body).status == 200;
        } catch (Exception error) {
            Log.i(TAG, "멈춘 것을 알리지 못했습니다: " + error.getClass().getSimpleName());
            return false;
        }
    }

    // 로그인이나 등록이 바뀔 때까지 더 걸지 않는다. 앱을 열면 다시 알리면서 정해진다.
    private void stop() {
        keep = false;
        until = 0;
    }
}
