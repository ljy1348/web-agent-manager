import { Router, type RequestHandler } from "express";
import type { AppDatabase } from "../core/database";
import { requireAdmin, requestReauthentication, type AuthenticatedRequest } from "../core/auth";
import { writeAudit } from "../core/audit";
import type { UsageMonitor } from "../services/usage-monitor";
import type { SystemMetricsService } from "../services/system-metrics";
import type { FcmNotifier } from "../services/fcm";
import type { UsageRecord } from "../../shared/types";
import type { ProviderAdapter } from "../providers/provider";
import { parseUsageResetMoment, withAbsoluteResets } from "../services/usage-reset-notifier";
import { parseResetTime } from "../services/rate-limit-resume";
import { disabledProviders } from "../services/provider-preferences";
import { phrase } from "../../shared/i18n";

const WIDGET_PROVIDER_ORDER: Record<string, number> = {
  claude: 0,
  codex: 1,
  antigravity: 2,
  grok: 3,
};

type UsageWindowMetadata = Pick<ProviderAdapter, "id" | "usageWindowId" | "usageWindowLabels">;

interface ParsedUsageWindow {
  id: string;
  label?: string;
  usedPercent?: number | null;
  remainingPercent?: number | null;
  resetAt?: string | null;
}

// 주간 사용량이 이 비율(%) 이상이면 5시간 창 대신 주간 창과 주간 초기화 남은 시간을 위젯에 표시한다.
export const WIDGET_WEEKLY_FALLBACK_THRESHOLD = 95;

function isFiveHourWindow(window: ParsedUsageWindow): boolean {
  const id = window.id.toLowerCase();
  if (["session", "primary", "five_hour", "5h"].includes(id) || /(?:^|[-_])5h$/.test(id)) return true;
  return Boolean(window.label && /(5[\s-]*(?:h|hour)|5시간|current session)/i.test(window.label));
}

function isWeeklyWindow(window: ParsedUsageWindow): boolean {
  const id = window.id.toLowerCase();
  if (id === "weekly" || id.startsWith("weekly_") || /(?:^|[-_])weekly$/.test(id) || id === "secondary") return true;
  return Boolean(window.label && /(week|주간)/i.test(window.label));
}

// 초기화 시각까지 남은 시간을 위젯용 짧은 표기("3h 35m", "45m", "2d 4h")로 바꾼다.
export function formatResetCountdown(resetAt: string | null | undefined, nowMs = Date.now()): string | null {
  if (!resetAt || !resetAt.trim()) return null;
  const trimmed = resetAt.trim();
  // 연도가 없는 "August 21, 13:23"을 Node Date.parse가 2001년으로 해석하는 함정을 막기 위해 4자리 연도가 명시된 경우만 절대 시각으로 읽는다.
  const parsedIso = /\b\d{4}\b/.test(trimmed) ? Date.parse(trimmed) : Number.NaN;
  let targetMs: number | null = Number.isFinite(parsedIso) ? parsedIso : null;
  if (targetMs === null) {
    const now = new Date(nowMs);
    const parsed = parseUsageResetMoment(trimmed, now) ?? parseResetTime(trimmed, now);
    targetMs = parsed ? parsed.getTime() : null;
  }
  if (targetMs === null) return null;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return null;
  const totalMinutes = Math.max(1, Math.ceil(diffMs / 60_000));
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) return remMinutes > 0 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

// 위젯은 5시간 창을 우선 표시하되, 주간 한도가 95% 이상 찼으면 주간 창 기준으로 전환한다.
function selectMobileWidgetUsage(row: UsageRecord, adapter: UsageWindowMetadata | undefined, nowMs: number) {
  let windows: ParsedUsageWindow[] = [];
  try {
    windows = row.details_json ? (JSON.parse(row.details_json) as { windows?: ParsedUsageWindow[] }).windows ?? [] : [];
  } catch {
    windows = [];
  }
  const fiveHour = windows.find(isFiveHourWindow) ?? null;
  const weekly = windows.find(isWeeklyWindow) ?? null;
  let chosen: ParsedUsageWindow | null = null;
  if (fiveHour && weekly) {
    chosen = typeof weekly.usedPercent === "number" && weekly.usedPercent >= WIDGET_WEEKLY_FALLBACK_THRESHOLD ? weekly : fiveHour;
  } else {
    chosen = fiveHour
      ?? weekly
      ?? windows.find((window) => window.id === adapter?.usageWindowId)
      ?? windows[0]
      ?? null;
  }
  const windowId = chosen?.id ?? adapter?.usageWindowId ?? null;
  const windowLabel = (windowId ? adapter?.usageWindowLabels?.[windowId] : null)
    ?? (chosen ? (isWeeklyWindow(chosen) ? "주간" : isFiveHourWindow(chosen) ? "5시간" : null) : null);
  const usedPercent = typeof chosen?.usedPercent === "number" ? chosen.usedPercent : row.used_percent;
  const remainingPercent = typeof chosen?.remainingPercent === "number"
    ? chosen.remainingPercent
    : (typeof usedPercent === "number" ? Math.max(0, 100 - usedPercent) : row.remaining_percent);
  const resetAt = chosen ? (chosen.resetAt ?? null) : row.reset_at;
  return {
    windowLabel,
    usedPercent,
    remainingPercent,
    resetAt,
    resetIn: formatResetCountdown(resetAt, nowMs),
  };
}

// 홈 화면 위젯이 필요한 사용량·CPU·메모리만 작은 응답으로 구성한다. 설정에서 끈 공급자는 제외한다.
export function buildMobileWidgetSnapshot(database: AppDatabase, usageRows: UsageRecord[], system: ReturnType<SystemMetricsService["snapshot"]>, adapters: UsageWindowMetadata[] = [], nowMs = Date.now()) {
  const accounts = database.prepare("SELECT id, label, is_default FROM agent_accounts").all() as Array<{ id: number; label: string; is_default: number }>;
  const accountLabels = new Map(accounts.map((row) => [row.id, row.label]));
  const defaultAccountIds = new Set(accounts.filter((row) => row.is_default === 1).map((row) => row.id));
  const adapterById = new Map(adapters.map((adapter) => [adapter.id, adapter]));
  const disabled = disabledProviders(database);
  const visibleRows = usageRows
    .filter((row) => !disabled.has(row.provider))
    .slice()
    .sort((left, right) => {
      const leftOrder = WIDGET_PROVIDER_ORDER[left.provider] ?? 99;
      const rightOrder = WIDGET_PROVIDER_ORDER[right.provider] ?? 99;
      if (leftOrder !== rightOrder) return leftOrder - rightOrder;
      const leftDefault = defaultAccountIds.has(left.account_id) ? 0 : 1;
      const rightDefault = defaultAccountIds.has(right.account_id) ? 0 : 1;
      if (leftDefault !== rightDefault) return leftDefault - rightDefault;
      return left.account_id - right.account_id;
    });
  const latest = system.latest;
  return {
    capturedAt: new Date(nowMs).toISOString(),
    usage: visibleRows.map((row) => {
      const selected = selectMobileWidgetUsage(row, adapterById.get(row.provider), nowMs);
      return {
        provider: row.provider,
        accountLabel: accountLabels.get(row.account_id) ?? null,
        // 추가 계정만 사용자가 붙인 이름을 준다. 기본 계정은 앱이 공급자 이름으로 표시한다(#126).
        accountName: defaultAccountIds.has(row.account_id) ? null : accountLabels.get(row.account_id) ?? null,
        windowLabel: selected.windowLabel,
        usedPercent: selected.usedPercent,
        remainingPercent: selected.remainingPercent,
        resetAt: selected.resetAt,
        resetIn: selected.resetIn,
        dataStatus: row.data_status,
      };
    }),
    system: latest ? {
      timestamp: latest.timestamp,
      cpuPercent: latest.cpuPercent,
      // systeminformation의 used는 buff/cache까지 포함해 실제보다 크게 보이므로(#193), 웹 대시보드와 같이
      // 회수 가능한 메모리(available)를 뺀 값을 사용량으로 본다.
      memoryUsedPercent: latest.memory.total > 0 ? (latest.memory.total - latest.memory.available) / latest.memory.total * 100 : null,
    } : null,
  };
}

// Android WebView 앱의 위젯 스냅샷과 FCM 기기 등록 API를 구성한다.
export function createMobileRouter(database: AppDatabase, usage: UsageMonitor, metrics: SystemMetricsService, fcm: FcmNotifier, adapters: ProviderAdapter[] = []): Router {
  const router = Router();
  router.get("/mobile/widget", (_request, response) => {
    response.json(buildMobileWidgetSnapshot(database, usage.list().map(withAbsoluteResets), metrics.snapshot(), adapters));
  });
  router.get("/mobile/push", requireAdmin, (_request, response) => {
    const direct = fcm.status();
    response.json({ ...direct, deliveryMode: direct.enabled ? "direct" : "off" });
  });
  // 새 기기는 등록하면 계속 알림을 받으므로 최근 본인 확인이 필요하다. 앱은 화면을 열 때마다 같은 기기를 다시 등록하므로 이미 등록한 기기는 그대로 받는다.
  const confirmNewDevice: RequestHandler = (request: AuthenticatedRequest, response, next) => request.recentReauth || fcm.isRegistered(request.authUser!.id, request.body?.token) ? next() : requestReauthentication(response);
  router.post("/mobile/push-token", requireAdmin, confirmNewDevice, async (request: AuthenticatedRequest, response, next) => {
    try {
      const token = typeof request.body?.token === "string" ? request.body.token : "";
      const label = typeof request.body?.label === "string" ? request.body.label : undefined;
      fcm.registerDevice(request.authUser!.id, token, label);
      writeAudit(database, request.authUser!.id, "mobile.push.register", "push_device", null, { platform: "android" });
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });
  router.delete("/mobile/push-token", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const token = typeof request.body?.token === "string" ? request.body.token : "";
      fcm.unregisterDevice(request.authUser!.id, token);
      writeAudit(database, request.authUser!.id, "mobile.push.unregister", "push_device", null, { platform: "android" });
      response.status(204).end();
    } catch (error) {
      next(error);
    }
  });
  router.post("/mobile/push/test", requireAdmin, async (request: AuthenticatedRequest, response, next) => {
    try {
      const status = fcm.status();
      if (!status.enabled || status.registeredDevices === 0) return response.status(409).json({ error: phrase("FCM을 활성화하고 Android 기기를 등록해야 합니다.") });
      await fcm.notify(`fcm-test:${Date.now()}:${request.authUser!.id}`, "test", "Android 앱 FCM 알림 테스트입니다.");
      response.json({ requested: true });
    } catch (error) { next(error); }
  });
  return router;
}
