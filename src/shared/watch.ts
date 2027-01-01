import type { LocalizedText } from "./i18n";
import type { AlertLevel } from "./computer-status";
// 웹사이트·장비·백업 확인과 다른 도구에서 받은 알림(#278)에서 서버와 화면이 함께 쓰는 모양.

// web: 응답 코드와 인증서까지 본다. device: 연결되는지만 본다. backup: 이 컴퓨터의 파일 날짜를 본다.
export const WATCH_KINDS = ["web", "device", "backup"] as const;
export type WatchKind = (typeof WATCH_KINDS)[number];
// 백업이 이만큼 새로 생기지 않으면 알린다.
export const BACKUP_MAX_DAYS = [1, 2, 3, 7, 14, 31] as const;

// 가장 최근에 확인한 결과. 응답 본문은 담지 않는다.
export interface WatchResult {
  checkedAt: string;
  ok: boolean;
  // 문제가 없으면 null이다.
  reason: LocalizedText | null;
  responseMs: number | null;
  certificate: { issuedAt: string; expiresAt: string } | null;
  // 백업 폴더에서 가장 최근에 바뀐 파일.
  newest: { name: string; at: string; bytes: number } | null;
}

export interface WatchItem {
  id: number;
  kind: WatchKind;
  name: string;
  // 주소의 물음표 뒤는 빼고 준다. 뺀 것이 있으면 hidden이 참이다.
  target: string;
  hidden: boolean;
  maxAgeDays: number;
  enabled: boolean;
  // 백업을 실제로 되돌려 봤다고 사용자가 적은 날짜(YYYY-MM-DD). WAM이 확인한 것이 아니다.
  restoreCheckedOn: string | null;
  result: WatchResult | null;
}

export interface WatchSource { id: number; name: string; createdAt: string; lastReceivedAt: string | null }

export type WatchAlertKind = "response" | "certificate" | "backup" | "received";
export interface WatchAlert {
  id: number;
  kind: WatchAlertKind;
  // 확인 항목이나 보낸 도구의 이름.
  origin: string;
  title: string;
  body: string;
  level: AlertLevel;
  // 시작과 끝을 알 수 없는 알림이다. 하루 동안 다시 오지 않으면 저절로 끝난다.
  note: boolean;
  count: number;
  openedAt: string;
  lastAt: string;
  closedAt: string | null;
}

export interface WatchOverview { items: WatchItem[]; sources: WatchSource[]; alerts: WatchAlert[]; channelReady: boolean }

const DAY_MS = 86_400_000;

// 인증서를 언제부터 알릴지 본다. 며칠짜리 인증서가 늘 경고로 보이지 않게 전체 기간에 맞춰 줄인다.
export function certificateLevel(certificate: { issuedAt: string; expiresAt: string }, now: number): AlertLevel | null {
  const left = Date.parse(certificate.expiresAt) - now;
  const life = Date.parse(certificate.expiresAt) - Date.parse(certificate.issuedAt);
  if (left <= Math.min(3 * DAY_MS, life / 10)) return "danger";
  return left <= Math.min(14 * DAY_MS, life / 3) ? "warn" : null;
}

export const daysLeft = (expiresAt: string, now: number): number => Math.max(0, Math.floor((Date.parse(expiresAt) - now) / DAY_MS));
