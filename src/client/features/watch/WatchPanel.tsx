import React, { useCallback, useEffect, useRef, useState } from "react";
import { Bot, Copy, Plus } from "lucide-react";
import type { AssistChoices } from "../../../shared/computer-status";
import { BACKUP_MAX_DAYS, certificateLevel, daysLeft, WATCH_KINDS, type WatchAlert, type WatchItem, type WatchKind, type WatchOverview } from "../../../shared/watch";
import { useComputerApi, useComputerScope } from "../../computer-scope";
import { copyText } from "../../lib/clipboard";
import { agoLabel, bytes } from "../../lib/format";
import { formatDate, serverText, t } from "../../lib/i18n";
import "./watch.css";

const REFRESH_MS = 30_000;
type Change = (path: string, method: string, body?: unknown) => Promise<WatchOverview & { url?: string; chatId?: number }>;

const kindLabel = (kind: WatchKind): string => (kind === "web" ? t("웹사이트") : kind === "device" ? t("장비") : t("백업"));
const shortTime = (value: string): string => formatDate(new Date(value), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const dayLabel = (value: string): string => formatDate(new Date(value), { dateStyle: "medium" });
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : t("저장하지 못했습니다."));
const within = (days: number): string => t("{count}일 안에 새 파일이 있어야 함", { count: days });
// 오늘 날짜를 이 기기의 시간대로 적는다.
const today = (): string => { const now = new Date(); return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10); };

// 문제가 있으면 이유를, 없으면 마지막으로 본 값을 한 줄로 적는다.
function statusLine(item: WatchItem): string {
  const { result } = item;
  if (!item.enabled) return t("확인을 멈췄습니다");
  if (!result) return t("확인 중");
  if (!result.ok) return serverText({ errorText: result.reason }) ?? t("확인하지 못했습니다.");
  if (item.kind === "backup") return t("파일 있음 · {ago}", { ago: agoLabel(result.newest?.at ?? null) ?? t("방금") });
  return t("응답함 · {ms}ms", { ms: result.responseMs ?? 0 });
}

// 사용자가 골라 눌러야만 AI를 부른다. 고르는 동안에는 아무것도 보내지 않는다.
function AlertAssist({ alert, onStarted }: { alert: WatchAlert; onStarted(chatId: number): void }): React.ReactElement {
  const api = useComputerApi();
  const [choices, setChoices] = useState<AssistChoices | null>(null);
  const [provider, setProvider] = useState("");
  const [projectId, setProjectId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true); setError("");
    try { await action(); } catch (caught) { setError(caught instanceof Error ? caught.message : t("채팅을 만들지 못했습니다.")); } finally { setBusy(false); }
  }
  const open = (): Promise<void> => run(async () => { const data = await api("/system/assist") as AssistChoices; setChoices(data); setProvider(data.providers[0]?.id ?? ""); });
  const start = (): Promise<void> => run(async () => { const data = await api(`/watches/alerts/${alert.id}/assist`, { method: "POST", body: JSON.stringify({ provider, projectId: projectId ? Number(projectId) : null }) }); onStarted(Number(data.chatId)); });

  return <>
    {!choices && <button type="button" className="primary watch-icon-button" disabled={busy} onClick={() => void open()}><Bot size={17} aria-hidden="true" />{t("AI에게 맡기기")}</button>}
    {choices && <div className="watch-assist">
      <label><span>AI</span><select value={provider} disabled={busy} onChange={(event) => setProvider(event.target.value)}>{choices.providers.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
      <label><span>{t("프로젝트")}</span><select value={projectId} disabled={busy} onChange={(event) => setProjectId(event.target.value)}>
        <option value="">{t("프로젝트 없음")}</option>{choices.projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <p className="muted">{t("이 알림의 내용을 AI에게 보냅니다. 지우거나 끄기 전에는 먼저 물어보라고 시킵니다.")}</p>
      <div className="watch-actions"><button type="button" className="primary" disabled={busy || !provider} onClick={() => void start()}>{busy ? t("채팅을 여는 중") : t("채팅 시작")}</button><button type="button" disabled={busy} onClick={() => setChoices(null)}>{t("취소")}</button></div>
    </div>}
    {error && <div className="error" role="alert">{error}</div>}
  </>;
}

// 아직 이어지는 문제 하나
function OpenAlert({ alert, change, onStarted }: { alert: WatchAlert; change: Change; onStarted(chatId: number): void }): React.ReactElement {
  const [error, setError] = useState("");
  return <li className={`watch-alert level-${alert.level}`}>
    <b>{alert.kind === "received" ? `${alert.origin}: ${alert.title}` : alert.title}</b>
    {alert.body && <p>{alert.body}</p>}
    <small>{alert.count > 1 ? t("{time}부터 · {count}번 옴", { time: shortTime(alert.openedAt), count: alert.count }) : t("{time}부터", { time: shortTime(alert.openedAt) })}</small>
    <div className="watch-actions">
      <AlertAssist alert={alert} onStarted={onStarted} />
      {alert.kind === "received" && <button type="button" onClick={() => { setError(""); change(`/watches/alerts/${alert.id}/close`, "POST").catch((caught) => setError(messageOf(caught))); }}>{t("끝난 일로 표시")}</button>}
    </div>
    {error && <div className="error" role="alert">{error}</div>}
  </li>;
}

// 확인할 곳을 새로 넣거나 고친다.
function ItemForm({ item, onSave, onCancel }: { item?: WatchItem; onSave(body: Record<string, unknown>): Promise<void>; onCancel(): void }): React.ReactElement {
  const [kind, setKind] = useState<WatchKind>(item?.kind ?? "web");
  const [name, setName] = useState(item?.name ?? "");
  // 가린 값이 있는 주소를 그대로 저장하면 그 값이 사라지므로 비워 두고, 다시 넣을 때만 바꾼다.
  const [target, setTarget] = useState(item && !item.hidden ? item.target : "");
  const [maxAgeDays, setMaxAgeDays] = useState(item?.maxAgeDays ?? 1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const hint = kind === "web" ? t("1분마다 응답과 인증서 만료일을 봅니다. 세 번 이어서 실패하면 알립니다.")
    : kind === "device" ? t("공유기나 NAS처럼 WAM을 설치하지 않은 장비가 응답하는지만 봅니다. 포트를 적으면 그 포트가 열려 있는지 봅니다.")
      : t("이 컴퓨터의 파일 날짜만 10분마다 봅니다. 백업이 제대로 됐는지, 복구가 되는지는 알 수 없습니다.");

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setError("");
    const body: Record<string, unknown> = { name, ...(kind === "backup" ? { maxAgeDays } : {}) };
    if (!item) Object.assign(body, { kind, target });
    else if (target.trim() && target !== item.target) body.target = target;
    try { await onSave(body); } catch (caught) { setError(messageOf(caught)); setBusy(false); }
  }

  return <form className="watch-form" onSubmit={(event) => void submit(event)}>
    {!item && <label><span>{t("종류")}</span><select value={kind} disabled={busy} onChange={(event) => setKind(event.target.value as WatchKind)}>{WATCH_KINDS.map((value) => <option key={value} value={value}>{kindLabel(value)}</option>)}</select></label>}
    <label><span>{kind === "backup" ? t("파일이나 폴더") : t("주소")}</span><input autoComplete="off" autoCapitalize="none" spellCheck={false} required={!item} disabled={busy} value={target}
      placeholder={item?.hidden ? t("바꿀 때만 전체 주소를 다시 넣으세요") : kind === "web" ? "https://example.com" : kind === "device" ? "192.168.0.1" : "/backup/db"} onChange={(event) => setTarget(event.target.value)} /></label>
    <label><span>{t("이름")}</span><input maxLength={100} disabled={busy} value={name} placeholder={t("비우면 주소를 씁니다")} onChange={(event) => setName(event.target.value)} /></label>
    {kind === "backup" && <label><span>{t("알리는 때")}</span><select value={maxAgeDays} disabled={busy} onChange={(event) => setMaxAgeDays(Number(event.target.value))}>{BACKUP_MAX_DAYS.map((days) => <option key={days} value={days}>{t("{count}일 동안 새 파일이 없으면", { count: days })}</option>)}</select></label>}
    <p className="muted">{hint}</p>
    <div className="watch-actions"><button type="submit" className="primary" disabled={busy || (!item && !target.trim())}>{busy ? t("확인 중") : item ? t("저장") : t("확인하고 등록")}</button><button type="button" disabled={busy} onClick={onCancel}>{t("취소")}</button></div>
    {error && <div className="error" role="alert">{error}</div>}
  </form>;
}

// 백업을 실제로 되돌려 봤는지는 사용자만 안다. 파일이 있다는 것과 헷갈리지 않게 따로 적는다.
function RestoreCheck({ item, change }: { item: WatchItem; change(body: unknown): Promise<unknown> }): React.ReactElement {
  const [date, setDate] = useState(item.restoreCheckedOn ?? today());
  return <div className="watch-restore">
    <p>{item.restoreCheckedOn ? t("{date}에 복구를 확인했다고 직접 적었습니다.", { date: formatDate(new Date(`${item.restoreCheckedOn}T00:00:00`), { dateStyle: "medium" }) }) : t("복구를 확인한 기록이 없습니다.")}</p>
    <p className="muted">{t("WAM은 파일이 있는지만 봅니다. 백업을 실제로 되돌려 본 뒤 그 날짜를 적어 두세요.")}</p>
    <div className="watch-actions"><input type="date" aria-label={t("복구를 확인한 날짜")} max={today()} value={date} onChange={(event) => setDate(event.target.value)} />
      <button type="button" disabled={!date} onClick={() => void change({ date })}>{t("복구 확인함으로 적기")}</button>
      {item.restoreCheckedOn && <button type="button" onClick={() => void change({ date: null })}>{t("기록 지우기")}</button>}</div>
  </div>;
}

function ItemRow({ item, change }: { item: WatchItem; change: Change }): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { result } = item;
  const path = `/watches/items/${item.id}`;
  const now = Date.now();
  const certificate = result?.certificate ?? null;
  const certificateState = certificate && certificateLevel(certificate, now);
  const state = !item.enabled || !result ? "waiting" : result.ok ? certificateState ? "warn" : "ok" : "bad";

  async function run(action: () => Promise<unknown>): Promise<void> {
    setBusy(true); setError("");
    try { await action(); } catch (caught) { setError(messageOf(caught)); } finally { setBusy(false); }
  }

  return <li className={`watch-item ${state}`}>
    <button type="button" className="watch-item-head" aria-expanded={open} onClick={() => { setOpen(!open); setEditing(false); }}>
      <i aria-hidden="true" /><span><b>{item.name}</b><small>{kindLabel(item.kind)} · {item.target}{item.hidden ? "?…" : ""}</small></span>
      <span className="watch-item-state"><em>{statusLine(item)}</em>
        {certificate && <small className={certificateState ? `level-${certificateState}` : ""}>{t("인증서 {count}일 남음", { count: daysLeft(certificate.expiresAt, now) })}</small>}
        {item.kind === "backup" && <small>{item.restoreCheckedOn ? t("복구 확인 {date} (직접 적음)", { date: formatDate(new Date(`${item.restoreCheckedOn}T00:00:00`), { dateStyle: "medium" }) }) : t("복구는 확인 안 됨")}</small>}</span>
    </button>
    {open && !editing && <div className="watch-item-body">
      <dl>
        {result && <div><dt>{t("확인한 시각")}</dt><dd>{shortTime(result.checkedAt)}</dd></div>}
        {certificate && <div><dt>{t("인증서 끝나는 날")}</dt><dd>{dayLabel(certificate.expiresAt)}</dd></div>}
        {result?.newest && <div><dt>{t("가장 최근 파일")}</dt><dd>{result.newest.name} · {shortTime(result.newest.at)} · {bytes(result.newest.bytes)}</dd></div>}
        {item.kind === "backup" && <div><dt>{t("기준")}</dt><dd>{within(item.maxAgeDays)}</dd></div>}
      </dl>
      {item.kind === "backup" && <RestoreCheck key={item.restoreCheckedOn ?? ""} item={item} change={(body) => run(() => change(`${path}/restore`, "PUT", body))} />}
      <div className="watch-actions">
        <button type="button" disabled={busy || !item.enabled} onClick={() => void run(() => change(`${path}/check`, "POST"))}>{busy ? t("확인 중") : t("지금 확인")}</button>
        <button type="button" disabled={busy} onClick={() => setEditing(true)}>{t("고치기")}</button>
        <button type="button" disabled={busy} onClick={() => void run(() => change(path, "PUT", { enabled: !item.enabled }))}>{item.enabled ? t("확인 멈추기") : t("다시 확인하기")}</button>
        <button type="button" className="danger" disabled={busy} onClick={() => { if (window.confirm(t("{name}의 확인을 그만두고 목록에서 뺄까요?", { name: item.name }))) void run(() => change(path, "DELETE")); }}>{t("목록에서 빼기")}</button>
      </div>
      {error && <div className="error" role="alert">{error}</div>}
    </div>}
    {open && editing && <div className="watch-item-body"><ItemForm item={item} onCancel={() => setEditing(false)} onSave={async (body) => { await change(path, "PUT", body); setEditing(false); }} /></div>}
  </li>;
}

// 다른 감시 도구의 알림을 받는 주소. 만든 직후에만 전체를 보여 준다.
function Sources({ overview, change }: { overview: WatchOverview; change: Change }): React.ReactElement {
  const [name, setName] = useState("");
  const [created, setCreated] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const onlyHere = /^https?:\/\/(?:localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(created);

  async function run(action: () => Promise<unknown>): Promise<void> {
    setBusy(true); setError("");
    try { await action(); } catch (caught) { setError(messageOf(caught)); } finally { setBusy(false); }
  }

  return <section className="watch-section"><h3>{t("다른 감시 도구의 알림 받기")}</h3>
    <p className="muted">{t("Uptime Kuma나 Pulse의 웹훅을 이 주소로 보내면 여기에 모이고, 바로 AI에게 맡길 수 있습니다. 알림이 왔다고 AI가 저절로 움직이지는 않습니다.")}</p>
    {overview.sources.length > 0 && <ul className="watch-list">{overview.sources.map((source) => { const ago = agoLabel(source.lastReceivedAt); return <li key={source.id} className="watch-source">
      <span><b>{source.name}</b><small>{ago ? t("마지막 알림 {ago}", { ago }) : t("아직 받은 알림이 없습니다")}</small></span>
      <button type="button" disabled={busy} onClick={() => { if (window.confirm(t("{name}의 받는 주소를 지울까요? 그 도구의 알림은 더 오지 않습니다.", { name: source.name }))) void run(() => change(`/watches/sources/${source.id}`, "DELETE")); }}>{t("지우기")}</button>
    </li>; })}</ul>}
    {created && <div className="watch-created" role="status">
      <b>{t("받는 주소를 만들었습니다. 지금만 보이니 바로 옮겨 주세요.")}</b>
      <code>{created}</code>
      <div className="watch-actions"><button type="button" className="primary watch-icon-button" onClick={() => copyText(created)}><Copy size={16} aria-hidden="true" />{t("복사")}</button><button type="button" onClick={() => setCreated("")}>{t("옮겼습니다")}</button></div>
      <ul className="muted">
        <li>{t("Uptime Kuma: 알림 종류를 Webhook, 방식을 POST로 고르고 주소에 붙여 넣습니다.")}</li>
        <li>{t("Pulse: 알림의 Webhook에서 Generic을 고르고 붙여 넣습니다. 내부망 주소면 Pulse의 Webhook Security에서 먼저 허용해야 합니다.")}</li>
        <li>{t("다른 도구: title과 message가 든 JSON을 POST로 보내면 됩니다.")}</li>
      </ul>
      {onlyHere && <p className="level-warn">{t("이 주소는 이 컴퓨터 안에서만 열립니다. 다른 장비에서 보내려면 그 장비가 여는 WAM 주소로 앞부분을 바꿔 주세요.")}</p>}
    </div>}
    <form className="watch-source-form" onSubmit={(event) => { event.preventDefault(); void run(async () => { const data = await change("/watches/sources", "POST", { name }); setCreated(data.url ?? ""); setName(""); }); }}>
      <input aria-label={t("알림을 보낼 도구의 이름")} placeholder={t("예: Uptime Kuma")} maxLength={100} value={name} disabled={busy} onChange={(event) => setName(event.target.value)} />
      <button type="submit" disabled={busy || !name.trim()}>{t("받는 주소 만들기")}</button>
    </form>
    {error && <div className="error" role="alert">{error}</div>}
  </section>;
}

// 등록한 웹사이트·장비·백업의 상태와 다른 도구에서 받은 알림을 보여준다(#278).
export function WatchPanel({ onOpenChat }: { onOpenChat(nodeId: string | null, chatId: number): void }): React.ReactElement {
  const api = useComputerApi();
  const nodeId = useComputerScope() ?? null;
  const [overview, setOverview] = useState<WatchOverview | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  // 바꾸는 사이에 걸쳐 있던 조회는 바꾸기 전의 값일 수 있어 버린다.
  const changes = useRef(0);

  useEffect(() => {
    let active = true;
    const load = (): void => {
      if (document.visibilityState !== "visible") return;
      const before = changes.current;
      api("/watches").then((data) => { if (active && before === changes.current && Array.isArray(data?.items)) { setOverview(data); setError(""); } })
        .catch((caught) => { if (active) setError(caught instanceof Error ? caught.message : t("불러오지 못했습니다.")); });
    };
    load();
    const timer = window.setInterval(load, REFRESH_MS);
    document.addEventListener("visibilitychange", load);
    return () => { active = false; window.clearInterval(timer); document.removeEventListener("visibilitychange", load); };
  }, [api]);

  const change = useCallback<Change>(async (path, method, body) => {
    changes.current += 1;
    try {
      const data = await api(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (Array.isArray(data?.items)) setOverview(data);
      return data;
    } finally { changes.current += 1; }
  }, [api]);

  const open = overview?.alerts.filter((alert) => !alert.closedAt) ?? [];
  const closed = overview?.alerts.filter((alert) => alert.closedAt) ?? [];
  return <article className="card watch-panel"><div className="card-top">{t("웹사이트·백업 확인")}</div>
    {error && <div className="error" role="alert">{error}</div>}
    {!overview && !error && <p className="muted">{t("불러오는 중…")}</p>}
    {overview && <>
      {!nodeId && !overview.channelReady && <p className="muted">{t("알림을 받을 곳이 없습니다. 설정의 알림에서 앱 푸시나 Slack, ntfy를 켜 주세요.")}</p>}
      {open.length > 0 && <section className="watch-section"><h3>{t("지금 살펴볼 일")}</h3><ul className="watch-list">{open.map((alert) => <OpenAlert key={alert.id} alert={alert} change={change} onStarted={(chatId) => onOpenChat(nodeId, chatId)} />)}</ul></section>}
      <section className="watch-section"><h3>{t("확인하는 곳")}</h3>
        {!overview.items.length && !adding && <p className="muted">{t("웹사이트, 공유기·NAS 같은 장비, 백업 폴더를 넣어 두면 문제가 생겼을 때 한 번, 돌아왔을 때 한 번 알립니다.")}</p>}
        {overview.items.length > 0 && <ul className="watch-list">{overview.items.map((item) => <ItemRow key={item.id} item={item} change={change} />)}</ul>}
        {adding ? <ItemForm onCancel={() => setAdding(false)} onSave={async (body) => { await change("/watches/items", "POST", body); setAdding(false); }} />
          : <button type="button" className="watch-icon-button" onClick={() => setAdding(true)}><Plus size={16} aria-hidden="true" />{t("확인할 곳 추가")}</button>}
      </section>
      <Sources overview={overview} change={change} />
      {closed.length > 0 && <details className="watch-section watch-history"><summary>{t("지난 알림 {count}개", { count: closed.length })}</summary><ul className="watch-list">{closed.map((alert) => <li key={alert.id}><b>{alert.kind === "received" ? `${alert.origin}: ${alert.title}` : alert.title}</b><small>{alert.note ? shortTime(alert.openedAt) : t("{time} · 끝남", { time: shortTime(alert.openedAt) })}</small></li>)}</ul></details>}
    </>}
  </article>;
}
