import type { AppDatabase } from "../core/database";
import { TextError } from "../core/text-error";

// 관리자가 "사용 안 함"으로 끈 공급자 목록을 읽는다(#194). 끈 공급자는 사용량 수집·인증 안내·새 채팅에서 빠진다.
export function disabledProviders(database: AppDatabase): Set<string> {
  const rows = database.prepare("SELECT provider FROM provider_preferences WHERE enabled = 0").all() as Array<{ provider: string }>;
  return new Set(rows.map((row) => row.provider));
}

// 공급자가 사용 중인지 확인한다. 설정 행이 없으면 사용 중이다.
export function isProviderEnabled(database: AppDatabase, provider: string): boolean {
  return !disabledProviders(database).has(provider);
}

// 새 채팅을 만들기 전에 끈 공급자인지 확인한다. 기존 채팅을 다시 여는 경로에는 쓰지 않는다.
export function assertProviderEnabled(database: AppDatabase, provider: string, label: string = provider): void {
  if (!isProviderEnabled(database, provider)) throw new TextError("{label}은(는) 사용 안 함으로 꺼 둔 공급자입니다. 설정의 공급자 사용에서 다시 켜세요.", { label });
}

// 공급자 사용 여부를 저장한다. 사용량 수집 재구성은 호출부(UsageMonitor)가 이어서 처리한다.
export function setProviderEnabled(database: AppDatabase, provider: string, enabled: boolean): void {
  database.prepare(`
    INSERT INTO provider_preferences(provider, enabled, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(provider) DO UPDATE SET enabled = excluded.enabled, updated_at = CURRENT_TIMESTAMP
  `).run(provider, enabled ? 1 : 0);
}
