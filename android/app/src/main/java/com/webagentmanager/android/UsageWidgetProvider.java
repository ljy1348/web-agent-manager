package com.webagentmanager.android;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.util.TypedValue;
import android.view.View;
import android.widget.RemoteViews;

// 1×1은 넘겨 보는 카드, 그보다 크면 한 줄에 계정 하나씩 보여주는 홈 화면 위젯이다.
public final class UsageWidgetProvider extends AppWidgetProvider {
    private static final String ACTION_REFRESH = "com.webagentmanager.android.action.REFRESH_WIDGET";
    private static final int WARNING_PERCENT = 95;
    private static final int WIDGET_PADDING_DP = 16;
    private static final int FOOTER_DP = 20;

    // 시스템 주기 갱신에서 현재 값을 먼저 그리고 백그라운드 API 갱신을 시작한다.
    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] appWidgetIds) {
        super.onUpdate(context, manager, appWidgetIds);
        renderAll(context);
        refreshAsync(context, goAsync());
    }

    // 크기가 바뀌면 즉시 적합한 레이아웃으로 다시 그린다.
    @Override
    public void onAppWidgetOptionsChanged(Context context, AppWidgetManager manager, int appWidgetId, Bundle options) {
        super.onAppWidgetOptionsChanged(context, manager, appWidgetId, options);
        render(context, manager, appWidgetId);
    }

    // 수동 새로고침 버튼 방송을 비동기 API 갱신으로 처리한다.
    @Override
    public void onReceive(Context context, Intent intent) {
        CrashReporter.install(context);
        super.onReceive(context, intent);
        if (ACTION_REFRESH.equals(intent.getAction())) refreshAsync(context, goAsync());
    }

    // Activity의 로그인·설정 완료 시 모든 위젯 갱신을 요청한다.
    public static void requestRefresh(Context context) {
        Intent intent = new Intent(context, UsageWidgetProvider.class).setAction(ACTION_REFRESH);
        context.sendBroadcast(intent);
    }

    // 네트워크 호출을 방송 제한 시간 안의 백그라운드 스레드에서 수행한다.
    private static void refreshAsync(Context context, PendingResult pendingResult) {
        Context appContext = context.getApplicationContext();
        new Thread(() -> {
            try {
                WidgetDataStore.save(appContext, WidgetApiClient.fetch(appContext));
            } catch (Exception error) {
                WidgetDataStore.saveError(appContext, error.getMessage() == null ? "갱신 실패" : error.getMessage());
            } finally {
                renderAll(appContext);
                pendingResult.finish();
            }
        }, "wam-widget-refresh").start();
    }

    // 설치된 모든 위젯 ID를 최신 저장 데이터로 다시 그린다.
    private static void renderAll(Context context) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        int[] ids = manager.getAppWidgetIds(new ComponentName(context, UsageWidgetProvider.class));
        for (int id : ids) render(context, manager, id);
    }

    // 런처가 준 실제 dp 크기로 1×1 카드와 목록 중 하나를 고른다.
    private static void render(Context context, AppWidgetManager manager, int appWidgetId) {
        Bundle options = manager.getAppWidgetOptions(appWidgetId);
        int width = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 110);
        int height = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 60);
        WidgetSnapshot snapshot = WidgetDataStore.load(context);
        String error = WidgetDataStore.error(context);
        if (width < 110 && height < 110) renderCompact(context, manager, appWidgetId, snapshot, error);
        else renderList(context, manager, appWidgetId, snapshot, error, width, height);
    }

    // 1×1에서는 StackView로 서버가 준 활성 공급자 카드를 위아래 스와이프한다.
    private static void renderCompact(Context context, AppWidgetManager manager, int id, WidgetSnapshot snapshot, String error) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_compact);
        Intent serviceIntent = new Intent(context, WidgetStackService.class);
        serviceIntent.putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id);
        serviceIntent.setData(Uri.parse(serviceIntent.toUri(Intent.URI_INTENT_SCHEME)));
        views.setRemoteAdapter(R.id.usage_stack, serviceIntent);
        views.setEmptyView(R.id.usage_stack, R.id.compact_empty);
        String compactEmptyText = snapshot == null
            ? emptyText(error)
            : (snapshot.usages == null || snapshot.usages.length == 0 ? "활성 공급자 없음" : "불러오는 중");
        views.setTextViewText(R.id.compact_empty, compactEmptyText);
        views.setPendingIntentTemplate(R.id.usage_stack, openAppPendingIntent(context));
        views.setOnClickPendingIntent(R.id.compact_refresh, refreshPendingIntent(context, id));
        manager.updateAppWidget(id, views);
        manager.notifyAppWidgetViewDataChanged(id, R.id.usage_stack);
    }

    // 계정마다 이름·사용률·남은 시간을 한 줄로 쌓는다. 폭이 좁으면 이름을 윗줄로 올리고, 높이가 모자라면
    // CPU·RAM 줄과 뒤쪽 계정부터 뺀다.
    private static void renderList(Context context, AppWidgetManager manager, int id, WidgetSnapshot snapshot, String error, int width, int height) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_list);
        WidgetSnapshot.Usage[] usages = snapshot == null || snapshot.usages == null ? new WidgetSnapshot.Usage[0] : snapshot.usages;
        boolean narrow = width < 110;
        int minimumRow = narrow ? 28 : 14;
        int available = height - WIDGET_PADDING_DP;
        boolean footer = usages.length == 0 || available - FOOTER_DP >= usages.length * minimumRow;
        if (footer) available -= FOOTER_DP;
        int count = Math.min(usages.length, Math.max(1, available / minimumRow));
        boolean small = count > 0 && available / count < (narrow ? 34 : 19);
        views.removeAllViews(R.id.usage_rows);
        for (int index = 0; index < count; index += 1) views.addView(R.id.usage_rows, usageRow(context, usages[index], narrow, small));
        views.setViewVisibility(R.id.widget_footer, footer ? View.VISIBLE : View.GONE);
        String status = snapshot == null
            ? emptyText(error)
            : narrow ? "" : "CPU " + percentText(snapshot.cpuPercent) + "  RAM " + percentText(snapshot.memoryPercent);
        views.setTextViewText(R.id.widget_status, status);
        bindCommonActions(context, views, id);
        manager.updateAppWidget(id, views);
    }

    // 계정 한 줄을 만든다. 한도에 거의 닿은 사용률은 색으로 알린다.
    private static RemoteViews usageRow(Context context, WidgetSnapshot.Usage usage, boolean narrow, boolean small) {
        RemoteViews row = new RemoteViews(context.getPackageName(), narrow ? R.layout.widget_row_narrow : R.layout.widget_row);
        row.setTextViewText(R.id.row_name, usage.providerName);
        row.setTextViewText(R.id.row_value, percentText(usage.usedPercent));
        row.setTextColor(R.id.row_value, usage.usedPercent >= WARNING_PERCENT ? 0xFFFF9A8B : 0xFFFFFFFF);
        // 좁은 칸에서는 가장 큰 단위만 남긴다("4h 35m" → "4h").
        row.setTextViewText(R.id.row_reset, narrow ? usage.shortReset.replaceFirst("^주간 ", "").split(" ")[0] : usage.shortReset);
        if (small) {
            row.setTextViewTextSize(R.id.row_name, TypedValue.COMPLEX_UNIT_SP, 10);
            row.setTextViewTextSize(R.id.row_value, TypedValue.COMPLEX_UNIT_SP, 11);
            row.setTextViewTextSize(R.id.row_reset, TypedValue.COMPLEX_UNIT_SP, 9);
        }
        return row;
    }

    // 루트 탭은 앱 열기, 새로고침 아이콘은 즉시 API 갱신으로 연결한다.
    private static void bindCommonActions(Context context, RemoteViews views, int id) {
        views.setOnClickPendingIntent(R.id.widget_root, openAppPendingIntent(context));
        views.setOnClickPendingIntent(R.id.widget_refresh, refreshPendingIntent(context, id));
    }

    // WebView 앱을 여는 불변 PendingIntent를 만든다.
    private static PendingIntent openAppPendingIntent(Context context) {
        Intent intent = new Intent(context, MainActivity.class).setAction("OPEN_WEB_AGENT_MANAGER");
        return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    // 특정 위젯의 수동 갱신 방송 PendingIntent를 만든다.
    private static PendingIntent refreshPendingIntent(Context context, int id) {
        Intent intent = new Intent(context, UsageWidgetProvider.class).setAction(ACTION_REFRESH).putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id);
        return PendingIntent.getBroadcast(context, id, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    // 미확인 비율은 대시로, 정상 값은 퍼센트로 표시한다.
    public static String percentText(int percent) {
        return percent < 0 ? "—" : percent + "%";
    }

    // 데이터가 없을 때 마지막 오류 또는 기본 안내를 표시한다.
    private static String emptyText(String error) {
        return error == null || error.isEmpty() ? "앱에서 로그인" : error;
    }
}
