package com.webagentmanager.android;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.accessibilityservice.GestureDescription;
import android.annotation.SuppressLint;
import android.annotation.TargetApi;
import android.app.KeyguardManager;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Bitmap;
import android.graphics.Path;
import android.graphics.Point;
import android.graphics.Rect;
import android.graphics.RectF;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Base64;
import android.view.Display;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

// 채팅에서 시킨 AI가 이 휴대폰의 화면을 읽고 조작하는 접근성 서비스(#372). 사용자가 접근성 설정에서 직접 켜야 한다.
// 조작하는 동안 표시를 띄우고, 사용자가 만지면 기다리고, 멈추기를 누르면 바로 그만둔다. 잠긴 화면은 풀지 않는다.
public final class PhoneControlService extends AccessibilityService {
    // 사용자의 손길이 이만큼 없으면 이어서 한다.
    private static final long QUIET_MS = 4_000;
    // 이만큼 기다려도 사용자가 계속 쓰면 하지 않았다고 알린다.
    private static final long USER_WAIT_MS = 15_000;
    // 조작한 뒤 화면이 이만큼 바뀌지 않으면 다 바뀐 것으로 본다.
    private static final long SETTLED_MS = 500;
    private static final long SETTLE_LIMIT_MS = 4_000;
    private static final long WAKE_WAIT_MS = 30_000;
    private static final int EVENTS = AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED | AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED | AccessibilityEvent.TYPE_WINDOWS_CHANGED | AccessibilityEvent.TYPE_VIEW_SCROLLED;

    private static volatile PhoneControlService running;
    private static volatile long wokenAt;

    // 휴대폰에서 멈춘 채팅과 그때
    private static final class Stop {
        final String server;
        final JSONObject by;
        final long at;

        Stop(String server, JSONObject by, long at) { this.server = server; this.by = by; this.at = at; }
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable rest = this::rest;
    private final PhoneScreen screen = new PhoneScreen(this);
    private PhoneBar bar;
    private PhoneLink link;
    private BroadcastReceiver screenReceiver;
    // 지금 쓰는 채팅과, 사용자가 휴대폰에서 멈춘 채팅마다 멈춘 것. 서버가 받았다고 할 때까지 남긴다.
    private volatile String user = "";
    private final ConcurrentHashMap<String, Stop> stops = new ConcurrentHashMap<>();
    private volatile JSONObject by;
    private volatile long stoppedAt;
    // 하던 일을 그만두라는 표시. 서버가 멈춘 것을 알게 돼 stops에서 지워도 하던 일은 끝까지 그만둔다.
    private volatile boolean halted;
    // 이번 일에서 확인을 마치고 조작을 시작했는지
    private boolean acted;
    private volatile long touchedAt;
    private volatile long changedAt;
    private volatile long ownTouchUntil;

    // 휴대폰에서 멈췄다. 하던 일을 그 자리에서 그만둔다.
    private static final class StoppedException extends Exception { }

    // 하지 못한 이유를 서버에 그대로 알린다.
    private static final class ReplyException extends Exception {
        final String status;
        ReplyException(String status, String message) { super(message); this.status = status; }
    }

    static PhoneControlService running() { return running; }

    // 서버가 깨웠다. 프로세스가 막 살아난 것이면 서비스가 이어진 뒤에 시작한다.
    static void wake() {
        wokenAt = SystemClock.elapsedRealtime();
        PhoneControlService service = running;
        if (service != null) service.link.start();
    }

    // 사용자가 접근성 설정에서 켜 두었는지. 서비스가 아직 뜨지 않았어도 알 수 있다.
    static boolean enabled(Context context) {
        String services = Settings.Secure.getString(context.getContentResolver(), Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES);
        if (services == null) return false;
        ComponentName own = new ComponentName(context, PhoneControlService.class);
        for (String name : services.split(":")) if (own.equals(ComponentName.unflattenFromString(name))) return true;
        return false;
    }

    PhoneLink link() { return link; }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        CrashReporter.install(this);
        bar = new PhoneBar(this, new PhoneBar.Listener() {
            @Override public void stopped() { stopByUser(); }
            @Override public void touched() { if (SystemClock.uptimeMillis() > ownTouchUntil) touchedAt = SystemClock.elapsedRealtime(); }
        });
        link = new PhoneLink(this);
        running = this;
        screenReceiver = new BroadcastReceiver() {
            @Override public void onReceive(Context context, Intent intent) { link.screenOn(); }
        };
        registerReceiver(screenReceiver, new IntentFilter(Intent.ACTION_SCREEN_ON));
        if (wokenAt > 0 && SystemClock.elapsedRealtime() - wokenAt < WAKE_WAIT_MS) link.start();
        PhoneLink.register(this, true);
    }

    @Override
    public boolean onUnbind(Intent intent) {
        close();
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        close();
        super.onDestroy();
    }

    // 접근성 설정에서 껐거나 서비스가 끝났다. 끈 것이면 서버에도 알린다.
    private void close() {
        if (running != this) return;
        running = null;
        link.close();
        bar.hide();
        main.removeCallbacks(rest);
        unregisterReceiver(screenReceiver);
        // 안드로이드가 설정을 고친 뒤에 확인한다. 앱을 새로 깔아 잠시 끊긴 것이면 켜져 있는 것으로 남는다.
        Context app = getApplicationContext();
        main.postDelayed(() -> PhoneLink.register(app, enabled(app)), 1_000);
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) { changedAt = SystemClock.elapsedRealtime(); }

    @Override
    public void onInterrupt() { }

    boolean screenOn() { return ((PowerManager) getSystemService(POWER_SERVICE)).isInteractive(); }

    // 서버가 시킨 일 하나를 하고 답을 만든다. 서버와 잇는 스레드에서 차례로 불린다.
    JSONObject perform(JSONObject request) throws Exception {
        JSONObject reply = new JSONObject();
        try {
            if ("release".equals(request.optString("type"))) { rest(); return reply.put("status", "ok"); }
            // 접근성을 끄는 중이면 표시 창을 띄울 수 없다.
            if (running != this) return reply.put("status", "failed").put("message", "휴대폰 조작이 꺼지는 중입니다.");
            JSONObject by = request.optJSONObject("by");
            this.by = by;
            halted = false;
            acted = false;
            user = by == null ? "" : by.optString("computer") + " " + by.optInt("chatId");
            // 앞서 알리지 못한 멈추기가 있으면 먼저 알린다. 그 뒤에 사용자가 다시 시킨 일인지는 서버가 안다.
            Stop untold = stops.get(user);
            if (untold != null) tell(user, untold);
            check();
            openScreen();
            use(by == null ? "" : by.optString("title"));
            waitForUser();
            if ("act".equals(request.optString("type"))) act(request);
            reply.put("status", "ok");
            if (request.optBoolean("screenshot")) answerPicture(reply, request.optJSONArray("hide"));
            else reply.put("screen", screen.read(displaySize()));
        } catch (StoppedException stopped) {
            // 서버가 받았다고 할 때까지 멈춘 것을 지우지 않는다. 이 답은 늦으면 버려진다.
            Stop stop = stops.get(user);
            reply = new JSONObject().put("status", "stopped").put("agoMs", SystemClock.elapsedRealtime() - (stop == null ? stoppedAt : stop.at));
        } catch (ReplyException refused) {
            reply = new JSONObject().put("status", refused.status);
            if (refused.getMessage() != null) reply.put("message", refused.getMessage());
            if ("changed".equals(refused.status)) reply.put("screen", screen.read(displaySize()));
        } catch (Exception error) {
            reply = new JSONObject().put("status", "failed").put("message", "휴대폰에서 오류가 났습니다: " + error.getClass().getSimpleName());
        }
        if ("act".equals(request.optString("type"))) reply.put("acted", acted);
        return reply;
    }

    // 사용자가 멈추기를 눌렀다. 서버에 바로 알리고, 알리지 못하면 다음 요청의 답으로 알린다.
    private void stopByUser() {
        String stopped = user;
        JSONObject chat = by;
        long at = SystemClock.elapsedRealtime();
        stoppedAt = at;
        halted = true;
        Stop stop = new Stop(link.server(), chat, at);
        stops.put(stopped, stop);
        link.tellStop(() -> tell(stopped, stop));
        bar.showStopped();
        main.removeCallbacks(rest);
        main.postDelayed(rest, 2_000);
    }

    // 멈춘 것을 서버에 알리고, 받았으면 지운다.
    private boolean tell(String user, Stop stop) {
        if (stops.get(user) != stop) return true;
        if (stop.by != null && !link.stopped(stop.server, stop.by, stop.at)) return false;
        stops.remove(user, stop);
        return true;
    }

    // 다 썼다. 표시를 거두고, 배터리를 쓰지 않게 화면 변화도 더 받지 않는다.
    private void rest() {
        main.removeCallbacks(rest);
        bar.hide();
        listen(0);
    }

    // 표시를 띄우고, 한동안 시키지 않으면 거둔다.
    private void use(String title) {
        listen(EVENTS);
        bar.show(title);
        main.removeCallbacks(rest);
        main.postDelayed(rest, PhoneLink.IDLE_MS);
    }

    // 앱들이 화면 변화를 알리는 것도 배터리를 쓰므로 조작하는 동안만 받는다.
    private void listen(int events) {
        AccessibilityServiceInfo info = getServiceInfo();
        if (info == null || info.eventTypes == events) return;
        info.eventTypes = events;
        setServiceInfo(info);
    }

    private void check() throws StoppedException { if (halted || stops.containsKey(user)) throw new StoppedException(); }

    // 잠겨 있으면 풀지 않고 알린다. 꺼져 있기만 하면 켠다.
    @SuppressLint("WakelockTimeout")
    @SuppressWarnings("deprecation")
    private void openScreen() throws Exception {
        KeyguardManager keyguard = (KeyguardManager) getSystemService(KEYGUARD_SERVICE);
        if (keyguard.isKeyguardLocked()) throw new ReplyException("locked", null);
        if (screenOn()) return;
        PowerManager.WakeLock lock = ((PowerManager) getSystemService(POWER_SERVICE)).newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP, "wam:phone-screen");
        // 조작 표시가 화면을 켜 두기까지만 붙잡는다.
        lock.acquire(5_000);
        pause(1_000);
        if (keyguard.isKeyguardLocked()) throw new ReplyException("locked", null);
        if (!screenOn()) throw new ReplyException("failed", "휴대폰의 화면을 켜지 못했습니다. 사용자에게 화면을 켜 달라고 알리세요.");
    }

    // 사용자가 만지는 동안 기다린다.
    private void waitForUser() throws Exception {
        long deadline = SystemClock.elapsedRealtime() + USER_WAIT_MS;
        while (touchedAt > 0 && SystemClock.elapsedRealtime() - touchedAt < QUIET_MS) {
            if (SystemClock.elapsedRealtime() > deadline) throw new ReplyException("user", null);
            pause(200);
        }
    }

    // 잠깐 쉰다. 그사이 멈추면 바로 끝낸다.
    private void pause(long ms) throws Exception {
        long until = SystemClock.elapsedRealtime() + ms;
        do {
            check();
            Thread.sleep(Math.max(1, Math.min(100, until - SystemClock.elapsedRealtime())));
        } while (SystemClock.elapsedRealtime() < until);
        check();
    }

    // 화면이 다 바뀌기를 기다린다.
    private void settle() throws Exception {
        long started = SystemClock.elapsedRealtime();
        pause(SETTLED_MS);
        while (SystemClock.elapsedRealtime() - changedAt < SETTLED_MS && SystemClock.elapsedRealtime() - started < SETTLE_LIMIT_MS) pause(100);
    }

    private void act(JSONObject request) throws Exception {
        String action = request.optString("action");
        boolean allowed = confirm(request, action);
        acted = true;
        if ("back".equals(action)) press(GLOBAL_ACTION_BACK);
        else if ("home".equals(action)) press(GLOBAL_ACTION_HOME);
        else if ("recents".equals(action)) press(GLOBAL_ACTION_RECENTS);
        else {
            Target at = target(request.optJSONObject("at"));
            Target to = target(request.optJSONObject("to"));
            switch (action) {
                case "tap": tap(at); break;
                case "long_press": longPress(at); break;
                case "drag": drag(at.point, to.point); break;
                case "swipe": swipe(at, request.optString("direction")); break;
                case "type": type(at, request.optString("text"), request.optBoolean("submit"), allowed); break;
                default: throw new ReplyException("failed", "이 앱이 모르는 조작입니다. 사용자에게 앱을 새 버전으로 바꾸어 달라고 알리세요.");
            }
        }
        settle();
    }

    // 누르기 바로 앞에 지금 화면을 서버에 보내 해도 되는지 묻는다. 무엇을 물어야 하고 무엇을 허용했는지는 서버만 안다.
    // 묻는 사이에 화면이 바뀌었거나 사용자가 만졌으면 다시 묻는다. 여기서 changed로 끝나면 아무것도 누르지 않은 것이다.
    // 결제를 허용한 것이면(clock) true다.
    private boolean confirm(JSONObject request, String action) throws Exception {
        boolean aims = request.has("at");
        boolean free = "swipe".equals(action) && request.getJSONObject("at").optString("ref").isEmpty();
        for (int turn = 0; turn < 5; turn++) {
            waitForUser();
            long asked = SystemClock.elapsedRealtime();
            JSONObject seen = aims ? screen.read(displaySize()) : null;
            // 다른 컴퓨터가 시킨 일이면 서버의 답과 상관없이 WAM이 보이는 화면을 누르거나 쓰지 않는다.
            if (seen != null && seen.optBoolean("wam") && !"swipe".equals(action) && by != null && !by.isNull("computer")) throw new ReplyException("refused", "다른 컴퓨터의 채팅은 휴대폰의 WAM 화면을 누르거나 WAM에 글을 쓸 수 없습니다. 사용자에게 직접 해 달라고 알리세요.");
            JSONObject verdict = link.check(request.optString("id"), seen);
            check();
            if (verdict == null) throw new ReplyException("failed", "서버에 확인받지 못해 누르지 않았습니다. 휴대폰의 인터넷이 느리거나 끊겼을 수 있습니다. 잠시 뒤 다시 하세요.");
            if (!verdict.optBoolean("go")) break;
            if (touchedAt > asked) continue;
            if (seen == null || PhoneScreen.same(seen, screen.read(displaySize()), verdict.optString("clock"), free ? null : request.optJSONObject("at"), request.optJSONObject("to"))) {
                // 다시 읽는 사이에 멈췄으면 누르지 않는다.
                check();
                return verdict.has("clock");
            }
        }
        throw new ReplyException("changed", null);
    }

    private void press(int global) throws Exception { if (!performGlobalAction(global)) throw new ReplyException("failed", null); }

    // 누를 것과 그 자리. 번호 없이 자리만 준 것이면 node는 그 자리의 단추이고 없을 수 있다.
    private static final class Target {
        final AccessibilityNodeInfo node;
        final Point point;
        final boolean byRef;
        Target(AccessibilityNodeInfo node, Point point, boolean byRef) { this.node = node; this.point = point; this.byRef = byRef; }
    }

    // 방금 읽고 확인받은 화면에서 찾는다.
    private Target target(JSONObject value) throws Exception {
        if (value == null) return null;
        String ref = value.optString("ref");
        Target target;
        if (ref.isEmpty()) {
            Point point = screen.toScreen(value.optDouble("x"), value.optDouble("y"));
            target = new Target(screen.at(point), point, false);
        } else {
            AccessibilityNodeInfo node = screen.find(ref);
            Rect box = node == null ? new Rect() : screen.boxOf(node);
            if (box.isEmpty()) throw new ReplyException("changed", null);
            target = new Target(node, new Point(box.centerX(), box.centerY()), true);
        }
        return target;
    }

    private void tap(Target at) throws Exception {
        // 표시나 키보드에 가려도 되게, 단추면 누르라고 바로 시킨다. 자리만 준 것은 그 자리를 누른다.
        // 단추가 받지 않았을 때 말없이 그 자리를 누르면 위에 겹친 다른 것이 눌릴 수 있다.
        if (at.byRef && at.node.isClickable()) {
            if (!at.node.performAction(AccessibilityNodeInfo.ACTION_CLICK)) throw new ReplyException("failed", "이 단추는 번호로 눌리지 않습니다. 화면을 다시 읽고 x, y로 누르세요.");
            return;
        }
        gesture(point(at.point), 60);
    }

    private void longPress(Target at) throws Exception {
        if (at.byRef && at.node.isLongClickable() && at.node.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK)) return;
        gesture(point(at.point), 800);
    }

    // 한쪽으로 튕긴다. 굴릴 목록을 주면 그 안에서 한다.
    private void swipe(Target at, String direction) throws Exception {
        Rect box = at != null && at.byRef ? screen.boxOf(at.node) : new Rect(screen.display());
        Point middle = at != null && !at.byRef ? at.point : new Point(box.centerX(), box.centerY());
        int dx = "left".equals(direction) ? -1 : "right".equals(direction) ? 1 : 0;
        int dy = "up".equals(direction) ? -1 : "down".equals(direction) ? 1 : 0;
        int shortest = Math.round(48 * getResources().getDisplayMetrics().density);
        int[] line = PhoneScreen.flick(middle.x, middle.y, box.width() * 3 / 10, box.height() * 3 / 10, dx, dy, screen.display().width(), screen.display().height(), shortest);
        gesture(line(new Point(line[0], line[1]), new Point(line[2], line[3])), 250);
    }

    // 칸의 글을 바꾼다. 칸이 아니면 누르지 않는다. 결제를 허용한 것이면(written) 글은 이미 들어 있으므로, 사용자가 본 그대로 확인만 누른다.
    private void type(Target at, String text, boolean submit, boolean written) throws Exception {
        AccessibilityNodeInfo field = at.node;
        if (field == null || !field.isEditable()) throw new ReplyException("failed", "글을 넣을 칸을 찾지 못했습니다.");
        field.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
        Bundle value = new Bundle();
        value.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
        if (!written && !field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, value)) throw new ReplyException("failed", "이 칸에는 글을 넣지 못했습니다. 화면의 키보드를 눌러 보세요.");
        if (!submit) return;
        pause(300);
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R || !field.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.getId())) {
            throw new ReplyException("failed", "글은 넣었지만 키보드의 확인을 누르지 못했습니다. 화면의 검색이나 이동 단추를 누르세요.");
        }
    }

    // 잠시 잡고 있다가 옮기고, 놓기 전에 멈춘다. 아이콘 옮기기와 밀기 단추에 모두 통한다.
    private void drag(Point from, Point to) throws Exception {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) { gesture(line(from, to), 1_200); return; }
        touch(bounds(from, to), () -> {
            GestureDescription.StrokeDescription hold = new GestureDescription.StrokeDescription(point(from), 0, 700, true);
            send(hold);
            // 이어지는 손짓은 앞 손짓이 끝난 자리에서 시작해야 한다. 한 점만 달라도 안드로이드가 거둔다. point는 오른쪽 옆 점에서 끝난다.
            GestureDescription.StrokeDescription move = hold.continueStroke(line(new Point(from.x + 1, from.y), to), 0, 700, true);
            send(move);
            send(move.continueStroke(point(to), 0, 200, false));
        });
    }

    private interface Strokes { void send() throws Exception; }

    private static Path point(Point at) {
        Path path = new Path();
        path.moveTo(at.x, at.y);
        path.lineTo(at.x + 1, at.y);
        return path;
    }

    private static Path line(Point from, Point to) {
        Path path = new Path();
        path.moveTo(from.x, from.y);
        path.lineTo(to.x, to.y);
        return path;
    }

    private static Rect bounds(Point from, Point to) {
        return new Rect(Math.min(from.x, to.x) - 1, Math.min(from.y, to.y) - 1, Math.max(from.x, to.x) + 1, Math.max(from.y, to.y) + 1);
    }

    private void gesture(Path path, long ms) throws Exception {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) throw new ReplyException("failed", "안드로이드 7부터 이 자리를 누를 수 있습니다.");
        RectF bounds = new RectF();
        path.computeBounds(bounds, true);
        Rect area = new Rect();
        bounds.roundOut(area);
        area.inset(-1, -1);
        touch(area, () -> send(new GestureDescription.StrokeDescription(path, 0, ms)));
    }

    // 멈추기 표시에 닿지 않게 비켜 두고 손짓을 보낸다. 그동안의 손길은 사용자의 것으로 보지 않는다.
    private void touch(Rect area, Strokes strokes) throws Exception {
        try {
            if (bar.giveWay(area)) pause(100);
            strokes.send();
        } finally {
            ownTouchUntil = SystemClock.uptimeMillis() + 300;
            bar.comeBack();
        }
    }

    // 손짓 하나를 보내고 끝나기를 기다린다. 사용자가 만지면 안드로이드가 손짓을 거둔다.
    @TargetApi(Build.VERSION_CODES.N)
    private void send(GestureDescription.StrokeDescription stroke) throws Exception {
        check();
        ownTouchUntil = SystemClock.uptimeMillis() + stroke.getDuration() + 1_000;
        CountDownLatch done = new CountDownLatch(1);
        boolean[] finished = {false};
        boolean sent = dispatchGesture(new GestureDescription.Builder().addStroke(stroke).build(), new GestureResultCallback() {
            @Override public void onCompleted(GestureDescription description) { finished[0] = true; done.countDown(); }
            @Override public void onCancelled(GestureDescription description) { done.countDown(); }
        }, main);
        if (!sent) throw new ReplyException("failed", null);
        done.await(stroke.getDuration() + 3_000, TimeUnit.MILLISECONDS);
        if (finished[0]) return;
        touchedAt = SystemClock.elapsedRealtime();
        throw new ReplyException("user", "하는 동안 사용자가 화면을 만져 끝내지 못했습니다. 잠시 뒤 다시 읽고 확인하세요.");
    }

    @SuppressWarnings("deprecation")
    private Point displaySize() {
        WindowManager windows = (WindowManager) getSystemService(WINDOW_SERVICE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Rect bounds = windows.getMaximumWindowMetrics().getBounds();
            return new Point(bounds.width(), bounds.height());
        }
        Point size = new Point();
        windows.getDefaultDisplay().getRealSize(size);
        return size;
    }

    // 지금 화면의 글과 사진을 담는다. 가릴 자리(hide)는 서버가 정한다. 찍는 사이에 칸이 움직였으면 다시 찍는다. 사진은 이 답에만 싣고 휴대폰에 남기지 않는다.
    private void answerPicture(JSONObject reply, JSONArray hide) throws Exception {
        JSONObject before = screen.read(displaySize());
        reply.put("screen", before);
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) { reply.put("message", "안드로이드 11부터 화면 사진을 볼 수 있습니다."); return; }
        Bitmap picture = null;
        for (int turn = 0; turn < 3 && picture == null; turn++) {
            picture = capture();
            JSONObject after = screen.read(displaySize());
            reply.put("screen", after);
            if (picture == null) break;
            if (!PhoneScreen.fields(before).equals(PhoneScreen.fields(after))) { picture.recycle(); picture = null; before = after; if (turn == 2) throw new ReplyException("failed", "화면이 계속 움직여 사진을 찍지 못했습니다. 글로 읽어 보세요."); }
        }
        if (picture == null || PhonePicture.isBlank(picture)) { reply.put("imageBlocked", true); return; }
        picture = PhonePicture.hide(picture, hide, screen.shown(), screen.scale());
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        picture.compress(Bitmap.CompressFormat.JPEG, 75, bytes);
        picture.recycle();
        reply.put("image", new JSONObject().put("data", Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)).put("mimeType", "image/jpeg"));
    }

    // 화면을 찍어 자리와 같은 비율로 줄인다. 찍기를 막은 창이면 null을 준다.
    @TargetApi(Build.VERSION_CODES.R)
    private Bitmap capture() throws Exception {
        for (int turn = 0; turn < 3; turn++) {
            CountDownLatch done = new CountDownLatch(1);
            Bitmap[] shot = {null};
            int[] failed = {0};
            takeScreenshot(Display.DEFAULT_DISPLAY, getMainExecutor(), new TakeScreenshotCallback() {
                @Override public void onSuccess(ScreenshotResult result) {
                    try { shot[0] = PhonePicture.shrink(result, screen.scale()); } finally { done.countDown(); }
                }
                @Override public void onFailure(int code) { failed[0] = code; done.countDown(); }
            });
            done.await(10, TimeUnit.SECONDS);
            if (shot[0] != null) return shot[0];
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && failed[0] == ERROR_TAKE_SCREENSHOT_SECURE_WINDOW) return null;
            // 안드로이드는 짧은 사이에 두 번 찍지 못하게 한다.
            pause(1_100);
        }
        throw new ReplyException("failed", "화면 사진을 찍지 못했습니다. 글로 읽어 보세요.");
    }
}
