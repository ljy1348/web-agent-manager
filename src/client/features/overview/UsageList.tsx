import React, { useState } from "react";
import { Ellipsis } from "lucide-react";
import { supportsFeature } from "../../../shared/providers";
import { resetCreditName, resetCreditRefills, type ConfirmedResetCredit, type ResetCreditKind } from "../../../shared/reset-credits";
import { ActionMenu } from "../../components/ActionMenu";
import { useComputerApi } from "../../computer-scope";
import { formatUsageResetAt, needsClaudeKeychain, usageAccountLabel, usageResetCredits, usageWindowText } from "../../lib/format";
import type { Json } from "../../types";
import { UsageRow } from "./UsageRow";
import { formatDate, t, tLabel } from "../../lib/i18n";

// ISO 문자열 타임스탬프를 사람이 읽기 쉬운 로컬 시각으로 바꾼다.
export function formatTimestamp(value: string | null | undefined): string {
  if (!value) return "-";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : formatDate(date, { month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

// 최소 단답을 보낸 원인을 대시보드용 짧은 한국어로 바꾼다.
function keepaliveReasonLabel(reason: string | null | undefined): string {
  if (reason === "claude_session_missing") return t("Claude 세션 창 없음");
  if (reason === "claude_session_zero") return t("Claude 세션 0%");
  if (reason === "codex_reset_zero") return t("Codex 사용량 0% 전환");
  if (reason === "antigravity_reset_zero") return t("Antigravity 5시간 0% 전환");
  return t("사용량 초기화 감지");
}

// 초기화권 기한을 한 줄로 적는다. 여러 개면 가장 이른 것이다.
function resetCreditExpiry(count: number, expiresAt: string | null): string {
  if (!expiresAt) return t("기한 정보 없음");
  return count > 1 ? t("가장 이른 기한 {time}", { time: formatUsageResetAt(expiresAt) }) : t("기한 {time}", { time: formatUsageResetAt(expiresAt) });
}

// 사용량 카드에 초기화권을 종류별로 보이고, 관리자는 쓸 종류를 고른다(#352). redeeming은 지금 쓰는 중인 종류다.
function ResetCreditsSummary({ record, canRedeem, redeeming, onRedeem }: { record: Json; canRedeem: boolean; redeeming: string | null; onRedeem(kind?: ResetCreditKind): void }): React.ReactElement | null {
  const credits = usageResetCredits(record);
  if (!credits) return null;
  const button = (kind?: ResetCreditKind): React.ReactElement => <button type="button" className="usage-reset-redeem" aria-label={kind && t("{name} 사용하기", { name: tLabel(resetCreditName(kind)) })} disabled={redeeming !== null} onClick={() => onRedeem(kind)}>{redeeming === (kind?.id ?? "") ? t("사용 중…") : t("사용하기")}</button>;
  if (!credits.kinds) return <div className="usage-reset-credits">
    <strong>{t("초기화권")}</strong>
    <b>{t("{count}개", { count: credits.availableCount })}</b>
    <span>{resetCreditExpiry(credits.availableCount, credits.expiresAt)}</span>
    {canRedeem && credits.availableCount > 0 && button()}
  </div>;
  // 공급자가 개수만 주고 상세에서 빠뜨린 것이 있으면 숨기지 않고 따로 적는다.
  const unknown = credits.limitOnly ? 0 : credits.availableCount - credits.kinds.reduce((sum, kind) => sum + (kind.limitOnly ? 0 : kind.count), 0);
  return <div className="usage-reset-credits">
    <strong>{t("초기화권")}</strong>
    <ul className="usage-reset-kinds">
      {credits.kinds.map((kind) => <li key={kind.id}>
        <div><b>{tLabel(resetCreditName(kind))} · {t("{count}개", { count: kind.count })}</b>
          <span>{t("채워지는 한도: {limits}", { limits: tLabel(resetCreditRefills(kind.id)) })}</span>
          <span>{kind.limitOnly ? t("5시간 한도에 걸린 동안만 사용 가능") : resetCreditExpiry(kind.count, kind.expiresAt)}</span></div>
        {canRedeem && button(kind)}
      </li>)}
      {unknown > 0 && <li><div><b>{t("종류를 확인하지 못한 초기화권")} · {t("{count}개", { count: unknown })}</b></div></li>}
    </ul>
  </div>;
}

// 맥에서 Claude 초기화권을 읽지 못할 때 이유와 허용 버튼을 보여준다(#207).
function KeychainNotice({ record, canAllow, onAllow }: { record: Json; canAllow: boolean; onAllow(): void }): React.ReactElement | null {
  if (!needsClaudeKeychain(record)) return null;
  return <div className="usage-reset-credits">
    <strong>{t("초기화권")}</strong>
    <span>{record.claude_keychain === "blocked" ? t("맥이 키체인 접근을 막았습니다") : t("키체인 읽기를 허용하면 볼 수 있습니다")}</span>
    {canAllow && <button type="button" className="usage-reset-redeem" onClick={onAllow}>{record.claude_keychain === "blocked" ? t("다시 시도") : t("허용")}</button>}
  </div>;
}

const usageKey = (item: Json): string => `${item.provider}:${item.account_id}`;

// 공급자와 사용량 구간의 이름을 찾는다.
export function usageLabels(providers: Json[]): { providerLabel(provider: string): string; usageWindowLabel(provider: string, window: Json): string } {
  const providerLabel = (provider: string): string => providers.find((item: Json) => item.id === provider)?.label || provider;
  const usageWindowLabel = (provider: string, window: Json): string => {
    const metadata = providers.find((item: Json) => item.id === provider);
    return usageWindowText(metadata?.usageWindowLabels?.[window.id] || window.label || "") || t("사용량");
  };
  return { providerLabel, usageWindowLabel };
}

// 계정별 사용 한도와 관리 메뉴. 대시보드는 메인, 컴퓨터 관리 화면은 그 컴퓨터의 것을 다룬다(#311).
export function UsageList({ usage, providers, admin, refresh }: { usage: Json[]; providers: Json[]; admin: boolean; refresh(): unknown }): React.ReactElement {
  const api = useComputerApi();
  const { providerLabel, usageWindowLabel } = usageLabels(providers);
  // 새로고침 버튼으로 해당 공급자의 사용량을 즉시 다시 조회하도록 요청한다(실제 파싱 결과는
  // usage_updated 브로드캐스트를 통해 usage 목록이 갱신되면서 반영된다).
  async function refreshUsage(provider: string): Promise<void> {
    try {
      await api(`/usage/${provider}/refresh`, { method: "POST" });
    } catch (error: any) {
      window.alert(error?.message || t("사용량 새로고침 요청에 실패했습니다."));
    }
  }
  const [restartingUsageMonitor, setRestartingUsageMonitor] = useState<string | null>(null);
  // 공급자 모델 캐시와 실패 폴백 PTY를 비운 뒤 direct 수집을 다시 시작한다. API 경로 이름은
  // 이전 클라이언트 호환을 위해 restart를 유지한다(실행 중인 채팅에는 영향이 없다).
  async function restartUsageMonitor(provider: string): Promise<void> {
    setRestartingUsageMonitor(provider);
    try {
      await api(`/usage/${provider}/restart`, { method: "POST" });
    } catch (error: any) {
      window.alert(error?.message || t("사용량 수집기 재시작에 실패했습니다."));
    } finally {
      setRestartingUsageMonitor(null);
    }
  }
  const [redeemingResetCredit, setRedeemingResetCredit] = useState<{ key: string; kind: string } | null>(null);
  // 맥 키체인 읽기를 켜거나 끈다. 켤 때는 무엇을 읽는지 먼저 알린다(#207).
  async function setClaudeKeychain(enabled: boolean): Promise<void> {
    if (enabled && !window.confirm(t("맥 키체인에 있는 Claude 로그인 정보를 WAM이 읽도록 허용할까요?\n\n사용량과 초기화권을 조회하고 초기화권을 쓸 때만 읽고, 저장하거나 다른 컴퓨터로 보내지 않습니다. 맥 화면에 허용 창이 뜰 수 있습니다."))) return;
    try {
      await api("/usage/claude/keychain", { method: "PUT", body: JSON.stringify({ enabled }) });
      await refresh();
    } catch (error: any) {
      window.alert(error?.message || t("키체인 설정을 바꾸지 못했습니다."));
    }
  }

  // 어떤 한도가 채워지는지 확인받은 뒤 고른 종류의 초기화권 하나를 사용하고 대시보드 데이터를 다시 읽는다.
  async function redeemResetCredit(record: Json, kind?: ResetCreditKind): Promise<void> {
    const credits = usageResetCredits(record);
    if (!credits || (kind?.count ?? credits.availableCount) < 1) return;
    const label = providerLabel(record.provider);
    const kindName = kind && tLabel(resetCreditName(kind));
    // 종류를 묶은 값이 아니라 실제로 쓰일 것의 이름과 기한을 보인다.
    const using = kind?.next ?? kind; const expiresAt = using ? using.expiresAt : credits.expiresAt;
    const lines = [
      kindName ? t("{provider} {kind} 1개를 사용할까요?", { provider: label, kind: kindName }) : t("초기화권 1개를 사용해 현재 {name} 사용량을 초기화할까요?", { name: label }),
      t("채워지는 한도: {limits}", { limits: tLabel(resetCreditRefills(kind?.id ?? "")) }),
      ...(using?.label && using.label !== kindName ? [t("공급자가 준 이름: {name}", { name: using.label })] : []),
      ...(expiresAt ? [t("기한: {time}", { time: formatUsageResetAt(expiresAt) })] : []),
    ];
    // 확인하는 사이 다른 것이 쓰일 차례가 되면 서버가 쓰지 않게, 확인한 것을 함께 보낸다.
    const confirmed: ConfirmedResetCredit = using ? { label: using.label, expiresAt } : { expiresAt };
    if (!window.confirm(`${lines.join("\n")}\n\n${t("사용한 초기화권은 되돌릴 수 없습니다.")}`)) return;
    setRedeemingResetCredit({ key: usageKey(record), kind: kind?.id ?? "" });
    try {
      const { credits: left } = await api(`/usage/${record.provider}/reset-credit/redeem`, { method: "POST", body: JSON.stringify({ accountId: record.account_id, kind: kind?.id, confirmed }) });
      await refresh();
      window.alert([t("{name} 초기화권을 사용했습니다.", { name: label }), ...(kindName ? [t("종류: {kind}", { kind: kindName })] : []), ...(left ? [] : [t("남은 초기화권은 아직 확인하지 못했습니다. 잠시 뒤 목록을 다시 확인해 주세요.")])].join("\n"));
    } catch (error: any) {
      window.alert(error?.message || t("{name} 초기화권 사용에 실패했습니다.", { name: label }));
    } finally {
      setRedeemingResetCredit(null);
    }
  }
  // 사용량 파싱이 이상하거나 실패했을 때 숫자만으로는 원인을 알기 어려워, 파서에 실제로 넘어간
  // 원본 터미널 화면을 그대로 웹에서 볼 수 있게 한다(실사용 요청으로 추가).
  const [snapshots, setSnapshots] = useState<Record<string, { text: string; capturedAt: string } | null>>({});
  // 같은 공급자라도 계정마다 따로 조회하고 그 계정의 카드에만 연다(#221).
  async function loadSnapshot(item: Json): Promise<void> {
    try {
      const data = await api(`/usage/${item.provider}/snapshot?accountId=${item.account_id}`);
      setSnapshots((current) => ({ ...current, [usageKey(item)]: data.snapshot }));
    } catch (error: any) {
      window.alert(error?.message || t("터미널 스냅샷 조회에 실패했습니다."));
    }
  }
  function closeSnapshot(item: Json): void {
    setSnapshots((current) => { const next = { ...current }; delete next[usageKey(item)]; return next; });
  }
  return <>
      {usage.map((item: Json) => <UsageRow key={usageKey(item)} item={item} windowLabel={usageWindowLabel} name={providerLabel(item.provider)} account={usageAccountLabel(usage, item)}
        checkedText={item.monitor_status === "refreshing" ? t("새로고침 중…") : item.data_status === "stale" ? t("마지막 직접 확인 {time}", { time: formatTimestamp(item.last_success_at) }) : t("마지막 조회 {time}", { time: formatTimestamp(item.last_checked_at) })}
        menu={<ActionMenu className="usage-card-more" label={t("{name} 사용량 메뉴", { name: `${providerLabel(item.provider)}${usageAccountLabel(usage, item) ? ` ${usageAccountLabel(usage, item)}` : ""}` })} trigger={<Ellipsis size={18} aria-hidden="true" />}>
          <button type="button" disabled={item.monitor_status === "refreshing"} onClick={() => void refreshUsage(item.provider)}>{t("지금 다시 조회")}</button>
          <button type="button" disabled={restartingUsageMonitor === item.provider} title={t("사용량·모델 캐시와 실패 폴백을 초기화하고 direct 조회를 다시 시작합니다(실행 중인 채팅에는 영향 없음).")} onClick={() => void restartUsageMonitor(item.provider)}>{restartingUsageMonitor === item.provider ? t("재시작 중…") : t("수집기 재시작")}</button>
          {admin && <button type="button" onClick={() => void loadSnapshot(item)}>{t("조회 원본")}</button>}
          {admin && (item.claude_keychain === "on" || item.claude_keychain === "blocked") && <button type="button" onClick={() => void setClaudeKeychain(false)}>{t("키체인 읽기 끄기")}</button>}
        </ActionMenu>}>
        {supportsFeature("resetCredits", item.provider) && <ResetCreditsSummary record={item} canRedeem={admin} redeeming={redeemingResetCredit?.key === usageKey(item) ? redeemingResetCredit.kind : null} onRedeem={(kind) => void redeemResetCredit(item, kind)} />}
        <KeychainNotice record={item} canAllow={admin} onAllow={() => void setClaudeKeychain(true)} />
        {item.keepalive_sent_at && <p className="usage-note">{t("세션 유지 단답 · 마지막 전송 {time} · {reason}", { time: formatTimestamp(item.keepalive_sent_at), reason: keepaliveReasonLabel(item.keepalive_reason) })}</p>}
        {usageKey(item) in snapshots && (snapshots[usageKey(item)]
          ? <div className="usage-snapshot">
              <div className="git-box-head"><h4>{t("사용량 조회 원본")}</h4><span>{formatTimestamp(snapshots[usageKey(item)]!.capturedAt)}</span><button onClick={() => closeSnapshot(item)}>{t("닫기")}</button></div>
              <pre className="usage-snapshot-text">{snapshots[usageKey(item)]!.text}</pre>
            </div>
          : <p className="muted">{t("아직 저장된 조회 원본이 없습니다(서버가 최근에 시작됐을 수 있음).")} <button onClick={() => closeSnapshot(item)}>{t("닫기")}</button></p>)}
      </UsageRow>)}
  </>;
}
