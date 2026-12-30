package com.webagentmanager.android;

import android.content.Context;
import android.os.Build;
import android.util.Log;

import com.google.firebase.FirebaseApp;
import com.google.firebase.messaging.FirebaseMessaging;

import org.json.JSONObject;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

// Firebase 설정이 있는 빌드에서 현재 로그인 세션에 Firebase Installation ID를 연결한다.
public final class PushRegistration {
    private static final String TAG = "PushRegistration";
    private static final ExecutorService EXECUTOR = Executors.newSingleThreadExecutor();

    // 등록 결과를 받을 화면. FCM이 뒤늦게 준 번호를 보내다 실패한 것도 알려야 다시 시도할 수 있다.
    private static volatile SyncSchedule.Done listener;

    private PushRegistration() {}

    // 닫은 화면에는 더 알리지 않는다. 그 사이 새 화면이 받기로 했으면 그대로 둔다.
    static void forget(SyncSchedule.Done closed) { if (listener == closed) listener = null; }

    // 결과를 받을 화면이 있으면 알린다.
    private static void report(boolean ok) {
        SyncSchedule.Done target = listener;
        if (target != null) target.done(ok);
    }

    // Firebase가 구성돼 있으면 최신 설치 ID 등록을 요청한다. 번호는 onRegistered로, 결과는 done으로 온다.
    static void sync(Context context, SyncSchedule.Done done) {
        listener = done;
        Context appContext = context.getApplicationContext();
        if (FirebaseApp.getApps(appContext).isEmpty()) { report(true); return; }
        EXECUTOR.execute(() -> unregisterStale(appContext));
        // 자동 초기화는 매니페스트에서 끄지 않는 한 기본으로 켜져 있어 setAutoInitEnabled(true)를 부르지 않는다.
        // firebase-messaging 25는 그 호출 안에서 설치 ID를 Tasks.await로 동기 대기해, 메인 스레드인
        // onPageFinished에서 부르면 IllegalStateException으로 앱이 종료됐다(#122).
        // register()는 Firebase 실행기로 넘기고 Task를 돌려주는 비동기 API라 여기서 불러도 된다.
        EXECUTOR.execute(() -> registerPending(appContext));
        FirebaseMessaging.getInstance().register().addOnCompleteListener(task -> {
            boolean requested = task.isSuccessful();
            if (!requested) Log.w(TAG, "FCM 설치 ID 등록 요청 실패", task.getException());
            EXECUTOR.execute(() -> { boolean ok = registerPending(appContext) && requested; if (listener == done) done.done(ok); });
        });
    }

    // 토큰 갱신 콜백에서 받은 값을 로그인 완료 뒤 재전송할 수 있게 보관한다.
    public static void rememberAndSync(Context context, String token) {
        Context appContext = context.getApplicationContext();
        ServerConfig.preferences(appContext).edit().putString("pending_fcm_token", token).apply();
        EXECUTOR.execute(() -> unregisterStale(appContext));
        EXECUTOR.execute(() -> report(registerPending(appContext)));
    }

    // 아직 서버에 보내지 못한 번호가 있으면 보낸다. 앞에서 이미 보냈으면 할 일이 없다.
    private static boolean registerPending(Context context) {
        String pending = ServerConfig.preferences(context).getString("pending_fcm_token", "");
        return pending.isEmpty() || register(context, pending);
    }

    // 다른 WAM으로 전환하면 이전 서버의 등록을 회수하고, 실패 시 다음 페이지 로드에서 재시도한다.
    public static void onServerChanging(Context context, String nextBaseUrl) {
        String previous = ServerConfig.preferences(context).getString("registered_fcm_server", "");
        String token = ServerConfig.preferences(context).getString("registered_fcm_token", "");
        if (previous.isEmpty() || token.isEmpty() || previous.equals(nextBaseUrl)) return;
        ServerConfig.preferences(context).edit().putString("stale_fcm_server", previous).putString("stale_fcm_token", token).apply();
        EXECUTOR.execute(() -> unregisterStale(context.getApplicationContext()));
    }

    // 세션 쿠키와 /auth/me의 CSRF 값을 사용해 토큰을 관리자 계정에 등록한다. 로그인 전이면 로그인이 바뀔 때 다시 불리므로 실패로 보지 않는다.
    private static boolean register(Context context, String token) {
        try {
            String oldToken = ServerConfig.preferences(context).getString("registered_fcm_token", "");
            String oldServer = ServerConfig.preferences(context).getString("registered_fcm_server", "");
            if (!oldToken.isEmpty() && !oldServer.isEmpty() && !oldToken.equals(token)) {
                ServerConfig.preferences(context).edit().putString("stale_fcm_server", oldServer).putString("stale_fcm_token", oldToken).apply();
                unregisterStale(context);
            }
            AuthenticatedApiClient.Session session = AuthenticatedApiClient.current(context);
            JSONObject body = new JSONObject();
            body.put("token", token);
            body.put("label", Build.MANUFACTURER + " " + Build.MODEL);
            AuthenticatedApiClient.Response registration = AuthenticatedApiClient.request(session, "/api/mobile/push-token", "POST", body);
            // 권한이 없는 계정이면 다시 해도 같으므로 로그인이 바뀔 때까지 기다린다. 번호는 남겨 둔다.
            if (registration.status == 403) return true;
            if (registration.status != 204) return false;
            ServerConfig.preferences(context).edit()
                    .remove("pending_fcm_token")
                    .putString("registered_fcm_token", token)
                    .putString("registered_fcm_server", session.baseUrl)
                    .apply();
            return true;
        } catch (AuthenticatedApiClient.SignedOutException signedOut) {
            return true;
        } catch (Exception ignored) {
            // 일시적 네트워크 실패. 번호는 남아 있어 다음 시도에서 다시 보낸다.
            return false;
        }
    }

    private static void unregisterStale(Context context) {
        String server = ServerConfig.preferences(context).getString("stale_fcm_server", "");
        String token = ServerConfig.preferences(context).getString("stale_fcm_token", "");
        if (server.isEmpty() || token.isEmpty()) return;
        try {
            AuthenticatedApiClient.Session session = AuthenticatedApiClient.current(context, server);
            JSONObject body = new JSONObject();
            body.put("token", token);
            if (AuthenticatedApiClient.request(session, "/api/mobile/push-token", "DELETE", body).status == 204) {
                // 중간에 다른 서버 전환이 발생했으면 새 회수 작업을 지우지 않는다.
                if (server.equals(ServerConfig.preferences(context).getString("stale_fcm_server", ""))
                        && token.equals(ServerConfig.preferences(context).getString("stale_fcm_token", ""))) {
                    ServerConfig.preferences(context).edit().remove("stale_fcm_server").remove("stale_fcm_token").apply();
                }
            }
        } catch (Exception ignored) {
            // 옛 서버가 오프라인이면 다음 앱 접속에서 다시 시도한다.
        }
    }
}
