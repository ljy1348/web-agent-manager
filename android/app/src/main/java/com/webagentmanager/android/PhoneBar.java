package com.webagentmanager.android;

import android.accessibilityservice.AccessibilityService;
import android.annotation.SuppressLint;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

// AI가 휴대폰을 쓰는 동안 다른 앱 위에 늘 보이는 표시와 멈추기 단추(#372).
// 이 창 밖을 만지면 알려 주는 창이라, 사용자가 휴대폰을 만지는지도 여기서 안다.
final class PhoneBar {
    interface Listener {
        // 멈추기를 눌렀다.
        void stopped();
        // 누군가 화면을 만졌다. AI의 손길도 들어온다.
        void touched();
    }

    // 표시를 둘 곳. 앞의 것부터 쓴다.
    private static final int[] PLACES = {Gravity.TOP | Gravity.CENTER_HORIZONTAL, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL, Gravity.CENTER_VERTICAL | Gravity.LEFT, Gravity.CENTER_VERTICAL | Gravity.RIGHT};
    private static final int MARGIN = 8;

    private final AccessibilityService service;
    private final Listener listener;
    private final Handler main = new Handler(Looper.getMainLooper());
    private LinearLayout view;
    private TextView label;
    private Button stop;
    private WindowManager.LayoutParams params;

    PhoneBar(AccessibilityService service, Listener listener) { this.service = service; this.listener = listener; }

    // 어느 채팅이 쓰는지 보인다. 이미 떠 있으면 글만 바꾼다.
    void show(String title) {
        run(() -> {
            // 그사이 접근성을 껐으면 창을 띄울 수 없다.
            if (PhoneControlService.running() != service) return;
            if (view == null) build();
            label.setText(title.isEmpty() ? "AI가 조작 중" : "AI가 조작 중 · " + title);
            stop.setVisibility(android.view.View.VISIBLE);
        });
    }

    // 멈춘 것을 알린 뒤 거둔다.
    void showStopped() {
        run(() -> {
            if (view == null) return;
            label.setText("멈췄습니다");
            stop.setVisibility(android.view.View.GONE);
        });
    }

    void hide() {
        run(() -> {
            if (view == null) return;
            manager().removeView(view);
            view = null;
        });
    }

    // AI의 손길이 이 표시에 닿지 않게 비켜 둔다. 비킨 곳에서도 멈추기를 누를 수 있다. 바꾼 것은 다음 화면을 그릴 때 적용되므로, 바꿨으면 true를 준다.
    boolean giveWay(Rect path) {
        boolean[] changed = {false};
        run(() -> {
            if (view == null) return;
            int[] at = new int[2];
            view.getLocationOnScreen(at);
            if (!Rect.intersects(path, new Rect(at[0], at[1], at[0] + view.getWidth(), at[1] + view.getHeight()))) return;
            Rect screen = new Rect();
            view.getWindowVisibleDisplayFrame(screen);
            for (int place : PLACES) {
                Rect box = new Rect();
                Gravity.apply(place, view.getWidth(), view.getHeight(), screen, 0, dp(MARGIN), box);
                // 창의 자리가 상태 표시줄만큼 어긋날 수 있어 넉넉히 본다.
                box.inset(-dp(MARGIN), -dp(MARGIN));
                if (Rect.intersects(path, box)) continue;
                params.gravity = place;
                manager().updateViewLayout(view, params);
                changed[0] = true;
                return;
            }
            // 비킬 곳이 없을 만큼 넓은 손짓이면 그동안만 통과시킨다.
            params.flags |= WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE;
            manager().updateViewLayout(view, params);
            changed[0] = true;
        });
        return changed[0];
    }

    // 비켜 둔 것을 되돌린다.
    void comeBack() {
        run(() -> {
            if (view == null || params.gravity == PLACES[0] && (params.flags & WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE) == 0) return;
            params.gravity = PLACES[0];
            params.flags &= ~WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE;
            manager().updateViewLayout(view, params);
        });
    }

    private WindowManager manager() { return (WindowManager) service.getSystemService(AccessibilityService.WINDOW_SERVICE); }

    private int dp(int value) { return Math.round(value * service.getResources().getDisplayMetrics().density); }

    @SuppressLint("ClickableViewAccessibility")
    private void build() {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(service.getColorStateList(R.color.navy).getDefaultColor());
        shape.setCornerRadius(dp(24));
        shape.setStroke(dp(1), service.getColorStateList(R.color.violet).getDefaultColor());
        view = new LinearLayout(service);
        view.setGravity(Gravity.CENTER_VERTICAL);
        view.setPadding(dp(16), 0, dp(4), 0);
        view.setBackground(shape);
        label = new TextView(service);
        label.setTextColor(Color.WHITE);
        label.setTextSize(14);
        label.setSingleLine(true);
        label.setEllipsize(TextUtils.TruncateAt.END);
        label.setMaxWidth(dp(200));
        label.setMinHeight(dp(48));
        label.setGravity(Gravity.CENTER_VERTICAL);
        label.setPadding(0, 0, dp(12), 0);
        view.addView(label);
        stop = new Button(service, null, android.R.attr.borderlessButtonStyle);
        stop.setText("멈추기");
        stop.setTextColor(service.getColorStateList(R.color.lime).getDefaultColor());
        stop.setTextSize(14);
        stop.setMinHeight(dp(48));
        stop.setOnClickListener(ignored -> listener.stopped());
        view.addView(stop);
        view.setOnTouchListener((target, event) -> {
            if (event.getActionMasked() == MotionEvent.ACTION_OUTSIDE) listener.touched();
            return false;
        });
        // 조작하는 동안 화면이 꺼져 잠기지 않게 켜 둔다.
        params = new WindowManager.LayoutParams(WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL | WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON, PixelFormat.TRANSLUCENT);
        params.gravity = PLACES[0];
        params.y = dp(MARGIN);
        manager().addView(view, params);
    }

    // 화면 일은 주 스레드에서 하고, 다른 스레드에서 부르면 끝날 때까지 잠깐 기다린다.
    private void run(Runnable work) {
        if (Looper.myLooper() == Looper.getMainLooper()) { work.run(); return; }
        CountDownLatch done = new CountDownLatch(1);
        main.post(() -> { try { work.run(); } finally { done.countDown(); } });
        try { done.await(2, TimeUnit.SECONDS); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
    }
}
