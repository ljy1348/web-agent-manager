package com.webagentmanager.android;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.LinkedHashMap;

// 위젯에 필요한 공급자 사용량과 CPU·메모리 비율만 보관한다.
public final class WidgetSnapshot {
    // 공급자 한 개의 식별자·표시 이름·부제(남은 초기화 시간)·사용률·초기화 시각을 보관한다.
    public static final class Usage {
        public final String provider;
        public final String providerName;
        public final String subtitle;
        public final String label;
        public final int usedPercent;
        public final String resetAt;
        public final String resetIn;

        // 공급자 한 개의 표시용 사용량을 만든다.
        Usage(String provider, String providerName, String subtitle, String label, int usedPercent, String resetAt, String resetIn) {
            this.provider = provider;
            this.providerName = providerName;
            this.subtitle = subtitle;
            this.label = label;
            this.usedPercent = usedPercent;
            this.resetAt = resetAt;
            this.resetIn = resetIn;
        }
    }

    public final Usage[] usages;
    public final Usage[] providerUsages;
    public final Usage claude;
    public final Usage codex;
    public final Usage grok;
    public final int cpuPercent;
    public final int memoryPercent;
    public final String capturedAt;

    // 파싱된 위젯 스냅샷을 하나의 불변 값으로 만든다.
    private WidgetSnapshot(Usage[] usages, Usage[] providerUsages, Usage claude, Usage codex, Usage grok, int cpuPercent, int memoryPercent, String capturedAt) {
        this.usages = usages;
        this.providerUsages = providerUsages;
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
        ArrayList<Usage> distinctProviders = new ArrayList<>();
        LinkedHashMap<String, Integer> providerSlots = new LinkedHashMap<>();
        Usage claude = new Usage("claude", "Claude", "", "Claude", -1, "", "");
        Usage codex = new Usage("codex", "Codex", "", "Codex", -1, "", "");
        Usage grok = new Usage("grok", "Grok", "", "Grok", -1, "", "");
        JSONArray usageRows = root.optJSONArray("usage");
        if (usageRows != null) {
            for (int index = 0; index < usageRows.length(); index += 1) {
                JSONObject row = usageRows.getJSONObject(index);
                String provider = row.optString("provider");
                String windowLabel = row.isNull("windowLabel") ? "" : row.optString("windowLabel");
                int percent = row.isNull("usedPercent") ? -1 : (int) Math.round(row.optDouble("usedPercent"));
                String resetAt = row.isNull("resetAt") ? "" : row.optString("resetAt");
                String resetIn = row.isNull("resetIn") ? "" : row.optString("resetIn");
                String name = displayLabel(provider);
                String subtitle = formatResetSubtitle(windowLabel, resetIn);
                String label = formatCardLabel(name, windowLabel, resetIn);
                Usage parsed = new Usage(provider, name, subtitle, label, clamp(percent), resetAt, resetIn);
                rows.add(parsed);
                // 같은 공급자의 다중 계정이 4개 카드 슬롯을 독점해 다른 활성 공급자를 밀어내지 않도록 공급자별 대표 1행을 뽑는다.
                String providerKey = provider == null || provider.isEmpty() ? "#row:" + index : provider;
                Integer existingIndex = providerSlots.get(providerKey);
                if (existingIndex == null) {
                    providerSlots.put(providerKey, distinctProviders.size());
                    distinctProviders.add(parsed);
                } else if (distinctProviders.get(existingIndex).usedPercent < 0 && parsed.usedPercent >= 0) {
                    distinctProviders.set(existingIndex, parsed);
                }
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
            distinctProviders.toArray(new Usage[0]),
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
