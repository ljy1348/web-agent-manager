import React, { useEffect, useMemo, useState } from "react";
import { MessageSquarePlus, Play, RotateCcw, Save, Trash2 } from "lucide-react";
import { api } from "../../api";
import type { Json } from "../../types";
import { scheduleTimingLabel, weekdayLabel, WEEKDAYS } from "../../lib/schedules";
import { enabledProviders } from "../../lib/providers";
import { serverLabel, t } from "../../lib/i18n";

type ScheduleMode = "new_chat" | "existing_chat";
type Repeat = "daily" | "weekly" | "interval" | "once";
const DEFAULT_WEEKDAYS = [1, 2, 3, 4, 5];

function browserTimezone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

function statusLabel(schedule: Json): string {
  if (schedule.last_status === "running") return t("실행 중");
  if (schedule.last_status === "success") return t("최근 실행 성공");
  if (schedule.last_status === "error") return t("최근 실행 실패");
  return t("실행 기록 없음");
}

// WAM 서버가 영구 보관하는 일일 프롬프트 일정을 생성·수정·실행·중지한다.
export function SchedulesView({ user, project, projects, providers, accounts, onOpenChat }: Json): React.ReactElement {
  const [schedules, setSchedules] = useState<Json[]>([]);
  const [chats, setChats] = useState<Json[]>([]);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [name, setName] = useState("");
  const [projectId, setProjectId] = useState<number>(Number(project?.id || projects?.[0]?.id || 0));
  const [mode, setMode] = useState<ScheduleMode>("new_chat");
  const [provider, setProvider] = useState(String(enabledProviders(providers)[0]?.id || "codex"));
  const [accountId, setAccountId] = useState("");
  const [chatId, setChatId] = useState("");
  const [dailyTime, setDailyTime] = useState("09:00");
  const [timezone, setTimezone] = useState(browserTimezone);
  // 매일, 고른 요일(#161), 일정 간격(#161), 지정한 날 한 번(#99) 가운데 하나로 실행한다.
  const [repeat, setRepeat] = useState<Repeat>("daily");
  const [weekdays, setWeekdays] = useState<number[]>(DEFAULT_WEEKDAYS);
  const [intervalAmount, setIntervalAmount] = useState("6");
  const [intervalUnit, setIntervalUnit] = useState("60");
  const [runDate, setRunDate] = useState("");
  const [prompt, setPrompt] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const providerAccounts = useMemo(() => (accounts || []).filter((account: Json) => account.provider === provider), [accounts, provider]);

  async function load(): Promise<void> {
    if (user?.role !== "admin") return;
    const data = await api("/prompt-schedules");
    setSchedules(data.schedules || []);
  }

  useEffect(() => { void load().catch((caught) => setError(caught instanceof Error ? caught.message : t("일정을 불러오지 못했습니다."))); }, [user?.role]);
  useEffect(() => {
    if (!editingId && project?.id) setProjectId(Number(project.id));
  }, [project?.id, editingId]);
  useEffect(() => {
    if (mode !== "existing_chat" || !projectId) { setChats([]); return; }
    void api(`/chats?projectId=${projectId}`).then((data) => {
      setChats(data.chats || []);
      setChatId((current) => current && (data.chats || []).some((chat: Json) => String(chat.id) === current) ? current : String(data.chats?.[0]?.id || ""));
    }).catch((caught) => setError(caught instanceof Error ? caught.message : t("채팅 목록을 불러오지 못했습니다.")));
  }, [mode, projectId]);

  function resetForm(): void {
    setEditingId(null);
    setName("");
    setProjectId(Number(project?.id || projects?.[0]?.id || 0));
    setMode("new_chat");
    setProvider(String(enabledProviders(providers)[0]?.id || "codex"));
    setAccountId("");
    setChatId("");
    setDailyTime("09:00");
    setTimezone(browserTimezone());
    setRunDate("");
    setRepeat("daily");
    setWeekdays(DEFAULT_WEEKDAYS);
    setIntervalAmount("6");
    setIntervalUnit("60");
    setPrompt("");
    setEnabled(true);
    setError("");
  }

  function edit(schedule: Json): void {
    setEditingId(Number(schedule.id));
    setName(schedule.name || "");
    setProjectId(Number(schedule.project_id));
    setMode(schedule.mode);
    setProvider(schedule.provider || "codex");
    setAccountId(schedule.account_id ? String(schedule.account_id) : "");
    setChatId(schedule.chat_id ? String(schedule.chat_id) : "");
    setDailyTime(schedule.daily_time || "09:00");
    setTimezone(schedule.timezone || browserTimezone());
    setRunDate(schedule.run_date || "");
    const minutes = Number(schedule.interval_minutes) || 0;
    const unit = [1440, 60, 1].find((size) => minutes && minutes % size === 0) ?? 60;
    setRepeat(schedule.run_date ? "once" : minutes ? "interval" : schedule.weekdays ? "weekly" : "daily");
    setWeekdays(schedule.weekdays ? String(schedule.weekdays).split(",").map(Number) : DEFAULT_WEEKDAYS);
    setIntervalAmount(minutes ? String(minutes / unit) : "6");
    setIntervalUnit(String(unit));
    setPrompt(schedule.prompt || "");
    setEnabled(schedule.enabled === 1 || schedule.enabled === true);
    setError("");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setBusy("save");
    setError("");
    try {
      const body = {
        name, projectId, mode, provider: mode === "new_chat" ? provider : null,
        accountId: mode === "new_chat" && accountId ? Number(accountId) : null,
        chatId: mode === "existing_chat" && chatId ? Number(chatId) : null,
        dailyTime, timezone, runDate: repeat === "once" ? runDate : null,
        weekdays: repeat === "weekly" ? weekdays : null,
        intervalMinutes: repeat === "interval" ? Number(intervalAmount) * Number(intervalUnit) : null, prompt, enabled,
      };
      await api(editingId ? `/prompt-schedules/${editingId}` : "/prompt-schedules", {
        method: editingId ? "PUT" : "POST",
        body: JSON.stringify(body),
      });
      resetForm();
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("일정을 저장하지 못했습니다."));
    } finally { setBusy(""); }
  }

  async function mutate(id: number, action: "run" | "toggle" | "delete", value?: boolean): Promise<void> {
    setBusy(`${action}:${id}`);
    setError("");
    try {
      if (action === "delete") {
        if (!window.confirm(t("이 일정을 삭제할까요? 생성된 채팅은 삭제되지 않습니다."))) return;
        await api(`/prompt-schedules/${id}`, { method: "DELETE" });
        if (editingId === id) resetForm();
      } else if (action === "toggle") {
        await api(`/prompt-schedules/${id}/enabled`, { method: "POST", body: JSON.stringify({ enabled: value }) });
      } else {
        await api(`/prompt-schedules/${id}/run`, { method: "POST" });
      }
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("일정 작업에 실패했습니다."));
    } finally { setBusy(""); }
  }

  if (user?.role !== "admin") return <section className="panel schedule-panel"><h2>{t("예약 입력")}</h2><p className="muted">{t("관리자만 예약 입력을 관리할 수 있습니다.")}</p></section>;

  return <div className="schedule-layout">
    <section className="panel schedule-editor">
      <div className="panel-title"><div><h2>{editingId ? t("일정 수정") : t("예약 입력")}</h2></div></div>
      <form onSubmit={submit}>
        <label>{t("일정 이름")}<input value={name} onChange={(event) => setName(event.target.value)} placeholder={t("매일 아침 스터디")} required maxLength={120} /></label>
        <div className="schedule-form-grid">
          <label>{t("프로젝트")}<select value={projectId || ""} onChange={(event) => setProjectId(Number(event.target.value))} required><option value="">{t("선택")}</option>{(projects || []).map((item: Json) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
          <label>{t("실행 방식")}<select value={mode} onChange={(event) => setMode(event.target.value as ScheduleMode)}><option value="new_chat">{t("매번 새 채팅 생성")}</option><option value="existing_chat">{t("지정 채팅에서 계속")}</option></select></label>
          {mode === "new_chat" ? <>
            <label>{t("공급자")}<select value={provider} onChange={(event) => { setProvider(event.target.value); setAccountId(""); }}>{enabledProviders(providers).map((item: Json) => <option key={item.id} value={item.id}>{item.label || item.displayLabel || item.id}</option>)}</select></label>
            <label>{t("계정")}<select value={accountId} onChange={(event) => setAccountId(event.target.value)}><option value="">{t("기본 계정")}</option>{providerAccounts.filter((account: Json) => !account.is_default).map((account: Json) => <option key={account.id} value={account.id}>{account.label}</option>)}</select></label>
          </> : <label className="full">{t("대상 채팅")}<select value={chatId} onChange={(event) => setChatId(event.target.value)} required><option value="">{t("채팅 선택")}</option>{chats.map((item) => <option key={item.id} value={item.id}>#{item.id} {item.title}</option>)}</select></label>}
          <label>{t("반복")}<select value={repeat} onChange={(event) => setRepeat(event.target.value as Repeat)}><option value="daily">{t("매일")}</option><option value="weekly">{t("매주 요일 선택")}</option><option value="interval">{t("일정 간격마다")}</option><option value="once">{t("한 번만")}</option></select></label>
          {repeat === "once" && <label>{t("실행 날짜")}<input type="date" value={runDate} onChange={(event) => setRunDate(event.target.value)} required /></label>}
          {repeat === "interval"
            ? <div className="schedule-interval"><label>{t("간격")}<input type="number" inputMode="numeric" min={1} value={intervalAmount} onChange={(event) => setIntervalAmount(event.target.value)} required /></label>
              <label>{t("단위")}<select value={intervalUnit} onChange={(event) => setIntervalUnit(event.target.value)}><option value="1">{t("분")}</option><option value="60">{t("시간")}</option><option value="1440">{t("일")}</option></select></label></div>
            : <label>{repeat === "daily" ? t("매일 시각") : t("실행 시각")}<input type="time" value={dailyTime} onChange={(event) => setDailyTime(event.target.value)} required /></label>}
          {repeat === "weekly" && <fieldset className="schedule-weekdays full"><legend>{t("요일")}</legend>{WEEKDAYS.map((day) => <button key={day} type="button" aria-label={weekdayLabel(day, "long")} aria-pressed={weekdays.includes(day)}
            onClick={() => setWeekdays((current) => current.includes(day) ? current.filter((item) => item !== day) : [...current, day].sort())}>{weekdayLabel(day)}</button>)}</fieldset>}
          <label>{t("시간대")}<input value={timezone} onChange={(event) => setTimezone(event.target.value)} required /></label>
        </div>
        <label>{t("입력할 문구")}<textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder={t("매일 이 프로젝트의 진행 상황을 확인하고 다음 학습 계획을 정리해줘.")} required maxLength={100000} /></label>
        <label className="check-row"><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} /><span>{t("저장 후 일정 활성화")}</span></label>
        <p className="schedule-note">{repeat === "interval"
          ? t("저장한 때부터 간격을 셉니다. 최소 15분입니다. 지정한 채팅이 아직 작업 중이면 끝난 뒤에 실행합니다.")
          : repeat === "once"
          ? t("지정한 날짜·시각에 한 번만 실행하고 자동으로 꺼집니다. 서버가 그때 꺼져 있었다면 다시 켜진 뒤 한 번 실행합니다.")
          : t("WAM 서버가 켜져 있으면 지정 시간대의 시각에 실행됩니다. 서버가 그 시각에 꺼져 있었다면 같은 날 다시 켜졌을 때 한 번 실행합니다.")}</p>
        {error && <div className="error">{error}</div>}
        <div className="dialog-actions">{editingId && <button type="button" onClick={resetForm}><RotateCcw size={15} />{t("새 일정")}</button>}<button className="primary" disabled={!!busy || !projectId || (repeat === "weekly" && !weekdays.length)}><Save size={15} />{busy === "save" ? t("저장 중…") : editingId ? t("수정 저장") : t("일정 추가")}</button></div>
      </form>
    </section>

    <section className="panel schedule-list-panel">
      <div className="panel-title"><div><h2>{t("등록된 일정")}</h2></div><span>{t("{count}개", { count: schedules.length })}</span></div>
      <div className="schedule-list">{schedules.length ? schedules.map((schedule) => {
        const active = schedule.enabled === 1 || schedule.enabled === true;
        return <article className={`schedule-card${active ? "" : " disabled"}`} key={schedule.id}>
          <div className="schedule-card-head"><div><strong>{schedule.name}</strong><span>{schedule.project_name} · {scheduleTimingLabel(schedule)} · {schedule.timezone}</span></div><span className={`schedule-status ${schedule.last_status || "idle"}`}>{statusLabel(schedule)}</span></div>
          <p>{schedule.prompt}</p>
          <small>{schedule.mode === "new_chat" ? `${t("매번 새 {provider} 채팅", { provider: schedule.provider })}${schedule.account_label ? ` · ${serverLabel(schedule.account_label)}` : ""}` : `${t("기존 채팅 #{id}", { id: schedule.chat_id })} ${schedule.chat_title || t("(삭제됨)")}`}</small>
          {schedule.last_error && <div className="error compact">{serverLabel(schedule.last_error)}</div>}
          <div className="schedule-actions">
            <button type="button" onClick={() => edit(schedule)}>{t("수정")}</button>
            <button type="button" onClick={() => void mutate(schedule.id, "toggle", !active)} disabled={!!busy}>{active ? t("일시정지") : t("다시 시작||일정")}</button>
            <button type="button" onClick={() => void mutate(schedule.id, "run")} disabled={!!busy}><Play size={14} />{t("지금 실행")}</button>
            {schedule.last_chat_id && <button type="button" onClick={() => onOpenChat(Number(schedule.last_chat_id))}><MessageSquarePlus size={14} />{t("최근 채팅")}</button>}
            <button type="button" className="danger" onClick={() => void mutate(schedule.id, "delete")} disabled={!!busy}><Trash2 size={14} />{t("삭제")}</button>
          </div>
        </article>;
      }) : <p className="resource-empty">{t("등록된 예약 입력이 없습니다.")}</p>}</div>
    </section>
  </div>;
}
