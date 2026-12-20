package com.webagentmanager.android;

import android.content.Intent;
import android.view.View;
import android.widget.RemoteViews;
import android.widget.RemoteViewsService;

// 1×1 위젯에서 서버가 준 활성 공급자 카드를 스와이프할 수 있는 컬렉션을 제공한다.
public final class WidgetStackService extends RemoteViewsService {
    // 런처가 요청한 StackView 데이터 팩토리를 생성한다.
    @Override
    public RemoteViewsFactory onGetViewFactory(Intent intent) {
        return new Factory();
    }

    // 저장된 최신 위젯 스냅샷을 공급자 수만큼 RemoteViews로 변환한다.
    private final class Factory implements RemoteViewsFactory {
        private WidgetSnapshot snapshot;

        // 초기 스냅샷을 읽는다.
        @Override public void onCreate() { snapshot = WidgetDataStore.load(WidgetStackService.this); }
        // 갱신 알림마다 새 스냅샷을 다시 읽는다.
        @Override public void onDataSetChanged() { snapshot = WidgetDataStore.load(WidgetStackService.this); }
        // 별도 자원이 없어 정리할 내용이 없다.
        @Override public void onDestroy() {}
        // 서버가 준 공급자 수만큼 카드를 반환한다.
        @Override public int getCount() { return snapshot == null || snapshot.usages == null ? 0 : snapshot.usages.length; }

        // 지정 위치의 공급자 카드와 앱 열기 fill-in intent를 만든다.
        @Override public RemoteViews getViewAt(int position) {
            RemoteViews views = new RemoteViews(getPackageName(), R.layout.widget_stack_item);
            WidgetSnapshot.Usage usage = snapshot == null || snapshot.usages == null || position < 0 || position >= snapshot.usages.length ? null : snapshot.usages[position];
            views.setTextViewText(R.id.stack_provider, usage == null ? "" : usage.providerName);
            int percent = usage == null ? -1 : usage.usedPercent;
            views.setTextViewText(R.id.stack_value, UsageWidgetProvider.percentText(percent));
            if (usage != null && usage.subtitle != null && !usage.subtitle.isEmpty()) {
                views.setTextViewText(R.id.stack_reset, usage.subtitle);
                views.setViewVisibility(R.id.stack_reset, View.VISIBLE);
            } else {
                views.setViewVisibility(R.id.stack_reset, View.GONE);
            }
            views.setOnClickFillInIntent(R.id.stack_item_root, new Intent());
            return views;
        }

        // 로딩 중에는 별도 뷰를 제공하지 않는다.
        @Override public RemoteViews getLoadingView() { return null; }
        // 두 카드 레이아웃이 동일하므로 뷰 유형은 하나다.
        @Override public int getViewTypeCount() { return 1; }
        // 위치를 안정 ID로 그대로 사용한다.
        @Override public long getItemId(int position) { return position; }
        // 공급자 순서가 스냅샷 배열과 같아 안정 ID를 사용한다.
        @Override public boolean hasStableIds() { return true; }
    }
}
