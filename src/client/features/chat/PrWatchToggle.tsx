import React, { useEffect, useState } from "react";
import { api, ApiError } from "../../api";
import { quickApi } from "../../lib/detail-views";
import { useRememberedState } from "../../lib/last-view";
import type { Json } from "../../types";
import { useDetailNotice } from "./detail-tabs";
import { serverLabel, t } from "../../lib/i18n";

const REFRESH_MS = 30_000;
const ROUND_CHOICES = [3, 5, 10, 20];

// 지금 상태를 한 줄로 알려준다.
export function prWatchStatus(watch: Json): string {
  const pr = watch.prNumber ? `PR #${watch.prNumber}` : "PR";
  // 서버가 저장한 한국어 값으로 나누므로 이 말은 번역하지 않는다.
  if (watch.state === "closed") return /^머지됨$/.test(watch.detail) ? t("{pr}이 머지되어 껐습니다.", { pr }) : t("{pr}이 닫혀서 껐습니다.", { pr });
  if (watch.state === "error") return t("GitHub를 확인하지 못했습니다. {detail}", { detail: serverLabel(watch.detail, watch.detailText) });
  if (!watch.enabled) return t("켜면 이 채팅의 PR에 달린 새 리뷰와 실패한 검사를 자동으로 넘겨 고치게 합니다.");
  if (watch.state === "limit") return t("{count}번 고쳐서 멈췄습니다. 의견이 더 남아 있습니다.", { count: watch.maxRounds });
  if (watch.state === "waiting") return t("이 브랜치에 열린 PR이 없습니다. PR을 올리면 확인하기 시작합니다.");
  return `${t("{pr} 확인 중 · {count}번 중 {rounds}번 넘김", { pr, count: watch.maxRounds, rounds: watch.rounds })}${watch.detail ? ` · ${serverLabel(watch.detail, watch.detailText)}` : ""}`;
}

// 채팅의 PR에 온 리뷰와 검사 실패를 이 채팅으로 받을지 정한다(#163).
export function PrWatchToggle({ chatId }: { chatId: number }): React.ReactElement | null {
  const [watch, setWatch] = useRememberedState<Json | null>(`pr-watch:${chatId}`, null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [number, setNumber] = useState("");
  const [bots, setBots] = useState<string | null>(null);
  const enabled = Boolean(watch?.enabled);
  // 정한 횟수를 다 써서 멈췄으면 더 할지 사용자가 정해야 한다.
  const stopped = enabled && watch!.state === "limit";
  const section = useDetailNotice(t("PR 리뷰 받기"), stopped ? "need" : null, stopped ? prWatchStatus(watch!) : "");
  useEffect(() => {
    let active = true;
    const load = (): void => {
      if (document.visibilityState === "hidden") return;
      // 이 기능이 없는 이전 버전 컴퓨터에서는 칸을 숨긴다.
      void quickApi(`/chats/${chatId}/pr-watch`).then((data) => { if (active && data.watch) setWatch(data.watch); }).catch((caught) => { if (active && caught instanceof ApiError && caught.status === 404) setWatch(null); });
    };
    load();
    const timer = enabled ? window.setInterval(load, REFRESH_MS) : undefined;
    return () => { active = false; window.clearInterval(timer); };
  }, [chatId, enabled]);
  if (!watch) return null;

  async function save(next: Json): Promise<void> {
    setSaving(true); setError("");
    try {
      const data = await api(`/chats/${chatId}/pr-watch`, { method: "PUT", body: JSON.stringify({ enabled, maxRounds: watch!.maxRounds, prNumber: watch!.manual ? watch!.prNumber : null, ...next }) });
      setWatch(data.watch); setNumber(""); setBots(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("바꾸지 못했습니다."));
    } finally { setSaving(false); }
  }
  return <section ref={section}><h3>{t("PR 리뷰 받기")}</h3>
    <label className="chat-detail-switch"><input type="checkbox" role="switch" checked={enabled} disabled={saving} onChange={() => void save({ enabled: !enabled, ...(enabled ? {} : watch.state === "closed" ? { prNumber: null } : {}) })} />{t("새 리뷰와 검사 실패를 이 채팅에 넘기기")}</label>
    <p role="status">{saving && !enabled ? t("PR을 찾는 중…") : prWatchStatus(watch)}</p>
    {enabled && watch.url && <a className="chat-detail-more pr-watch-link" href={watch.url} target="_blank" rel="noreferrer">{watch.title || `PR #${watch.prNumber}`}</a>}
    {enabled && watch.state === "limit" && <button type="button" className="chat-detail-more" disabled={saving} onClick={() => void save({})}>{t("{count}번 더 하기", { count: watch.maxRounds })}</button>}
    {enabled && <div className="pr-watch-options">
      <label>{t("최대 횟수")}<select value={watch.maxRounds} disabled={saving} onChange={(event) => void save({ maxRounds: Number(event.target.value) })}>{[...new Set([...ROUND_CHOICES, watch.maxRounds])].sort((left, right) => left - right).map((value) => <option key={value} value={value}>{t("{count}번", { count: value })}</option>)}</select></label>
      {(watch.state === "waiting" || watch.state === "error" || watch.manual) && <form onSubmit={(event) => { event.preventDefault(); void save({ prNumber: number ? Number(number) : null }); }}>
        <label>{t("PR 번호")}<input inputMode="numeric" pattern="[0-9]*" maxLength={9} placeholder={watch.manual ? String(watch.prNumber) : t("자동||짧게")} value={number} onChange={(event) => setNumber(event.target.value.replace(/\D/g, ""))} /></label>
        <button disabled={saving}>{number || !watch.manual ? t("찾기") : t("자동으로")}</button>
      </form>}
      {Array.isArray(watch.bots) && <form className="pr-watch-bots" onSubmit={(event) => { event.preventDefault(); void save({ bots: (bots ?? "").split(/[\s,]+/).filter(Boolean) }); }}>
        <label>{t("의견을 받을 봇")}<input autoCapitalize="none" spellCheck={false} maxLength={600} value={bots ?? watch.bots.join(", ")} onChange={(event) => setBots(event.target.value)} /></label>
        {bots !== null && <button disabled={saving}>{t("저장")}</button>}
      </form>}
    </div>}
    {error && <p className="chat-detail-error" role="alert">{error}</p>}
  </section>;
}
