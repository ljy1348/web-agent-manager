package com.webagentmanager.android;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;

// 위젯에 필요한 공급자 사용량과 CPU·메모리 비율만 보관한다.
public final class WidgetSnapshot {
    // 공급자 한 개의 식별자·표시 이름·부제(남은 초기화 시간)·사용률·초기화 시각을 보관한다.
    public static final class Usage {
        public final String provider;
        public final String providerName;
        public final String subtitle;
        public final String shortReset;
        public final String label;
        public final int usedPercent;
        public final String resetAt;
        public final String resetIn;

        // 공급자 한 개의 표시용 사용량을 만든다.
        Usage(String provider, String providerName, String subtitle, String shortReset, String label, int usedPercent, String resetAt, String resetIn) {
            this.provider = provider;
            this.providerName = providerName;
            this.subtitle = subtitle;
            this.shortReset = shortReset;
            this.label = label;
            this.usedPercent = usedPercent;
            this.resetAt = resetAt;
            this.resetIn = resetIn;
        }
    }

    public final Usage[] usages;
    public final Usage claude;
    public final Usage codex;
    public final Usage grok;
    public final int cpuPercent;
    public final int memoryPercent;
    public final String capturedAt;

    // 파싱된 위젯 스냅샷을 하나의 불변 값으로 만든다.
    private WidgetSnapshot(Usage[] usages, Usage claude, Usage codex, Usage grok, int cpuPercent, int memoryPercent, String capturedAt) {
        this.usages = usages;
        this.claude = claude;
        this.codex = codex;
        this.grok = grok;
        this.cpuPercent = cpuPercent;
        this.memoryPercent = memoryPercent;
        this.capturedAt = capturedAt;
    }

    // 서버의 모바일 위젯 JSON 응답에서 활성 공급자 사용량과 시스템 지표를 추출한다.
    public static WidgetSnapshot fromJson(String json) throws Exception {
        JSONObject root = new JSONObject(json);
        ArrayList<Usage> rows = new ArrayList<>();
        Usage claude = new Usage("claude", "Claude", "", "", "Claude", -1, "", "");
        Usage codex = new Usage("codex", "Codex", "", "", "Codex", -1, "", "");
        Usage grok = new Usage("grok", "Grok", "", "", "Grok", -1, "", "");
        JSONArray usageRows = root.optJSONArray("usage");
        if (usageRows != null) {
            for (int index = 0; index < usageRows.length(); index += 1) {
                JSONObject row = usageRows.getJSONObject(index);
                String provider = row.optString("provider");
                String windowLabel = row.isNull("windowLabel") ? "" : row.optString("windowLabel");
                int percent = row.isNull("usedPercent") ? -1 : (int) Math.round(row.optDouble("usedPercent"));
                String resetAt = row.isNull("resetAt") ? "" : row.optString("resetAt");
                String resetIn = row.isNull("resetIn") ? "" : row.optString("resetIn");
                // 추가 계정은 사용자가 붙인 이름으로 구분한다. 이전 서버는 이 값을 주지 않아 공급자 이름을 쓴다.
                String name = row.isNull("accountName") ? displayLabel(provider) : row.optString("accountName");
                String subtitle = formatResetSubtitle(windowLabel, resetIn);
                String label = formatCardLabel(name, windowLabel, resetIn);
                Usage parsed = new Usage(provider, name, subtitle, formatShortReset(windowLabel, resetIn), label, clamp(percent), resetAt, resetIn);
                rows.add(parsed);
                if (provider.equals("claude") && claude.usedPercent < 0) claude = parsed;
                if (provider.equals("codex") && codex.usedPercent < 0) codex = parsed;
                if (provider.equals("grok") && grok.usedPercent < 0) grok = parsed;
            }
        }
        JSONObject system = root.optJSONObject("system");
        int cpu = system == null || system.isNull("cpuPercent") ? -1 : clamp((int) Math.round(system.optDouble("cpuPercent")));
        int memory = system == null || system.isNull("memoryUsedPercent") ? -1 : clamp((int) Math.round(system.optDouble("memoryUsedPercent")));
        return new WidgetSnapshot(
            rows.toArray(new Usage[0]),
            claude,
            codex,
            grok,
            cpu,
            memory,
            root.optString("capturedAt", "")
        );
    }

    // 알려진 공급자 id를 좁은 위젯 카드에 잘리지 않는 표시 이름으로 바꾼다.
    private static String displayLabel(String provider) {
        if (provider.equals("claude")) return "Claude";
        if (provider.equals("codex")) return "Codex";
        if (provider.equals("grok")) return "Grok";
        if (provider.equals("antigravity")) return "AGY";
        return provider;
    }

    // 카드 하단 전용 줄에 표시할 남은 초기화 시간 문구를 만든다("3h 35m", 주간 전환 시 "주간 2d 4h").
    static String formatResetSubtitle(String windowLabel, String resetIn) {
        if (resetIn != null && !resetIn.isEmpty()) {
            if ("주간".equals(windowLabel)) return "주간 " + resetIn;
            return resetIn;
        }
        return windowLabel == null ? "" : windowLabel;
    }

    // 한 줄 목록의 좁은 칸에 맞게 줄인다. 주간 창은 가장 큰 단위만 남긴다("3h 35m", "주간 2d").
    static String formatShortReset(String windowLabel, String resetIn) {
        if (resetIn == null || resetIn.isEmpty()) return "";
        return "주간".equals(windowLabel) ? "주간 " + resetIn.split(" ")[0] : resetIn;
    }

    // 단일 문자열 라벨 호환용("Codex · 3h 35m", 주간 전환 시 "Codex 주간 · 2d 4h").
    static String formatCardLabel(String providerName, String windowLabel, String resetIn) {
        if (resetIn != null && !resetIn.isEmpty()) {
            if ("주간".equals(windowLabel)) return providerName + " 주간 · " + resetIn;
            return providerName + " · " + resetIn;
        }
        return windowLabel == null || windowLabel.isEmpty() ? providerName : providerName + " · " + windowLabel;
    }

    // 위젯 프로그레스 범위에 맞게 0~100으로 제한하고 미확인 값 -1은 보존한다.
    private static int clamp(int value) {
        return value < 0 ? -1 : Math.min(100, value);
    }
}
