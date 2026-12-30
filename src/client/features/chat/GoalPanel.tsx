import React, { useEffect, useState } from "react";
import { api, ApiError } from "../../api";
import { quickApi } from "../../lib/detail-views";
import { useRememberedState } from "../../lib/last-view";
import type { Json } from "../../types";
import { useDetailNotice } from "./detail-tabs";
import { serverLabel, t } from "../../lib/i18n";

const REFRESH_MS = 10_000;
const ROUND_CHOICES = [3, 5, 10, 20];

// 목표 반복이 어디까지 왔는지 한 줄로 알려준다.
export function goalStatus(goal: Json): string {
  if (goal.status !== "running") return serverLabel(goal.detail, goal.detailText);
  if (goal.phase === "judging") return t("{count}번 중 {round}번째 · 다른 에이전트가 평가하는 중", { count: goal.maxRounds, round: goal.round });
  if (!goal.round) return t("하던 일이 끝나면 시작합니다.");
  return goal.phase === "sending" ? t("{count}번 중 {round}번째 평가를 마치고 남은 일을 넘기는 중", { count: goal.maxRounds, round: goal.round }) : t("{count}번 중 {round}번째 작업 중", { count: goal.maxRounds, round: goal.round });
}

// 목표와 완료 기준을 정해 달성할 때까지 작업과 평가를 되풀이하게 한다(#164).
export function GoalPanel({ chatId, provider, running, providers, onOpenChat }: { chatId: number; provider: string; running: boolean; providers: Json[]; onOpenChat?: (chatId: number) => void }): React.ReactElement | null {
  const [goal, setGoal] = useRememberedState<Json | null | undefined>(`goal:${chatId}`, undefined);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [form, setForm] = useState({ goal: "", criteria: "", maxRounds: 5, judgeProvider: "" });
  const active = goal?.status === "running";
  const section = useDetailNotice(t("목표까지 반복"), active ? "working" : null, active ? goalStatus(goal!) : "");
  useEffect(() => {
    let current = true;
    const load = (): void => {
      if (document.visibilityState === "hidden") return;
      // 이 기능이 없는 이전 버전 컴퓨터에서는 칸을 숨긴다.
      void quickApi(`/chats/${chatId}/goal`).then((data) => { if (current && "goal" in data) setGoal(data.goal); }).catch((caught) => { if (current && caught instanceof ApiError && caught.status === 404) setGoal(undefined); });
    };
    load();
    const timer = active ? window.setInterval(load, REFRESH_MS) : undefined;
    return () => { current = false; window.clearInterval(timer); };
  }, [chatId, active]);
  if (goal === undefined) return null;

  async function send(options: RequestInit): Promise<void> {
    setSaving(true); setError("");
    try { setGoal((await api(`/chats/${chatId}/goal`, options)).goal); setEditing(false); } catch (caught) { setError(caught instanceof Error ? caught.message : t("바꾸지 못했습니다.")); } finally { setSaving(false); }
  }
  // 끝난 목표를 이어 할 때는 앞의 내용을 채워 둔다.
  function edit(): void {
    if (goal) setForm({ goal: goal.goal, criteria: goal.criteria, maxRounds: goal.maxRounds, judgeProvider: goal.judgeProvider });
    setError(""); setEditing(true);
  }
  return <section ref={section} className="goal-panel"><h3>{t("목표까지 반복")}</h3>
    {goal && !editing && <><p className="goal-panel-text">{goal.goal}</p><p role="status">{goalStatus(goal)}</p>
      {active && <><button type="button" className="work-stop" disabled={saving} onClick={() => void send({ method: "DELETE" })}>{t("반복 멈추기")}</button><p>{t("지금 하던 작업은 끝까지 하고 다음 반복만 멈춥니다.")}</p></>}
      {goal.verdict && <details><summary>{t("마지막 평가")}</summary><p className="goal-panel-text">{goal.verdict}</p></details>}
      {goal.judgeChatId && onOpenChat && <button type="button" className="chat-detail-more" onClick={() => onOpenChat(goal.judgeChatId)}>{t("평가 채팅 열기")}</button>}</>}
    {!goal && !editing && <p>{t("완료 기준을 정하면 다른 에이전트가 평가하고, 부족한 일을 이 채팅에 다시 넘깁니다.")}</p>}
    {!active && !editing && <button type="button" className="chat-detail-more" disabled={!running} onClick={edit}>{goal ? t("이어서 하기") : t("목표 정하기")}</button>}
    {!active && !editing && !running && <p>{t("터미널을 시작하면 쓸 수 있습니다.")}</p>}
    {editing && <form onSubmit={(event) => { event.preventDefault(); void send({ method: "POST", body: JSON.stringify({ ...form, judgeProvider: form.judgeProvider || undefined }) }); }}>
      <label>{t("목표")}<textarea required rows={3} maxLength={20_000} placeholder={t("예: 주문이 두 번 결제되는 문제를 고친다")} value={form.goal} onChange={(event) => setForm({ ...form, goal: event.target.value })} /></label>
      <label>{t("완료 기준")}<textarea required rows={4} maxLength={20_000} placeholder={t("예: 연달아 눌러도 주문이 하나만 생긴다\n전체 테스트가 통과한다")} value={form.criteria} onChange={(event) => setForm({ ...form, criteria: event.target.value })} /></label>
      <div className="pr-watch-options">
        <label>{t("최대 횟수")}<select value={form.maxRounds} onChange={(event) => setForm({ ...form, maxRounds: Number(event.target.value) })}>{[...new Set([...ROUND_CHOICES, form.maxRounds])].sort((left, right) => left - right).map((value) => <option key={value} value={value}>{t("{count}번", { count: value })}</option>)}</select></label>
        <label>{t("평가")}<select value={form.judgeProvider} onChange={(event) => setForm({ ...form, judgeProvider: event.target.value })}><option value="">{t("자동 (다른 공급자 우선)")}</option>{providers.map((item) => <option key={item.id} value={item.id}>{item.label}{item.id === provider ? ` ${t("(새 채팅)")}` : ""}</option>)}</select></label>
      </div>
      <p>{t("작업과 평가를 되풀이하므로 사용량이 많이 듭니다. 한도에 걸리면 멈춥니다.")}</p>
      <div className="goal-panel-actions"><button type="button" disabled={saving} onClick={() => setEditing(false)}>{t("취소")}</button><button className="primary" disabled={saving}>{saving ? t("시작하는 중…") : t("시작")}</button></div>
    </form>}
    {error && <p className="chat-detail-error" role="alert">{error}</p>}
  </section>;
}
