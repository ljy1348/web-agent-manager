import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bot, X } from "lucide-react";
import { canManage, DISK_DANGER_PERCENT, DISK_LIMITS, DISK_WARN_PERCENT, diskLimit, fullestDisk, LOCAL_COMPUTER_ID, MEMORY_LOW_AVAILABLE_PERCENT, memoryUsedPercent, MUTE_HOURS, type AssistChoices, type ComputerAlert, type HeartbeatStatus, type ComputerMode, type ComputerStatus, type DiskLimit, type WatchedComputer } from "../../../shared/computer-status";
import { api } from "../../api";
import { useDialogHistory } from "../../lib/dialog-history";
import { agoLabel, bytes } from "../../lib/format";
import { formatDate, serverText, t } from "../../lib/i18n";
import { ComputerScopeProvider } from "../../computer-scope";
import { HostServicesPanel, SERVICES_LABEL } from "./HostServicesPanel";
import "./computer-status.css";

const REFRESH_MS = 30_000;
const PLATFORMS: Record<string, string> = { linux: "Linux", darwin: "macOS", win32: "Windows" };

type Level = "" | "level-warn" | "level-danger"; // 전역 .danger 스타일(배경색)과 겹치지 않는 이름이다.
const percent = (value: number | null): string => (value === null ? "–" : `${Math.round(value)}%`);
const diskLevel = (used: number): Level => (used >= DISK_DANGER_PERCENT ? "level-danger" : used >= DISK_WARN_PERCENT ? "level-warn" : "");
const memoryLevel = (used: number | null): Level => (used !== null && 100 - used <= MEMORY_LOW_AVAILABLE_PERCENT ? "level-warn" : "");
const computerName = (computer: ComputerStatus): string => (computer.id === LOCAL_COMPUTER_ID ? t("이 컴퓨터") : computer.name);
const modeLabel = (mode: ComputerMode): string => (mode === "always" ? t("상시") : t("수시"));

// 카드 오른쪽 위의 상태. 정상이면 마지막 응답 시각만 보인다.
function stateLabel(computer: ComputerStatus): string {
  const ago = agoLabel(computer.lastResponseAt);
  switch (computer.state) {
    case "online": return ago ?? t("응답함");
    case "checking": return t("확인 중");
    case "outdated": return t("업데이트 필요");
    case "denied": return t("연결 거절됨");
    case "offline": return ago ? t("응답 없음 · {ago}", { ago }) : t("응답 없음");
  }
}

// 값을 못 받은 이유. 무엇을 하면 되는지까지 적는다.
function missingReason(computer: ComputerStatus): string {
  switch (computer.state) {
    case "outdated": return t("이 컴퓨터의 WAM이 옛 버전이라 상태를 볼 수 없습니다. 새 버전으로 업데이트해 주세요.");
    case "denied": return t("이 컴퓨터가 연결을 거절했습니다. 연결을 지우고 새 링크로 다시 연결해 주세요.");
    case "offline": return t("컴퓨터가 꺼져 있거나 인터넷에 연결돼 있지 않습니다.");
    default: return t("상태를 확인하고 있습니다.");
  }
}

// 알림 이력 한 줄에 적을 말.
function alertLabel(alert: ComputerAlert): string {
  if (alert.kind === "offline") return t("응답 없음");
  if (alert.kind === "memory") return t("메모리 부족");
  return t("디스크 {percent} · {mount}", { percent: percent(alert.percent), mount: alert.target });
}

function limitLabel(limit: DiskLimit): string {
  if (limit === 0) return t("알리지 않음");
  return limit === DISK_WARN_PERCENT ? t("{percent}%부터 알림 (기본)", { percent: limit }) : t("{percent}%부터 알림", { percent: limit });
}

// 오늘 끝나면 시각만 적어 좁은 화면에서도 잘리지 않게 한다.
const untilTime = (value: string): string => (new Date(value).toDateString() === new Date().toDateString() ? formatDate(new Date(value), { hour: "numeric", minute: "2-digit" }) : shortTime(value));
const shortTime = (value: string): string => formatDate(new Date(value), { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function Metric({ label, value, level }: { label: string; value: string; level: Level }): React.ReactElement {
  return <span className={`computer-metric ${level}`}><small>{label}</small><b>{value}</b></span>;
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }): React.ReactElement {
  return <div><dt>{label}</dt><dd>{children}</dd></div>;
}

// 그 컴퓨터에서 AI 채팅을 열어 원인 찾기를 맡긴다(#273). 시작을 눌러야만 AI를 쓴다.
function AssistForm({ computer, onStarted }: { computer: WatchedComputer; onStarted(chatId: number): void }): React.ReactElement {
  const [choices, setChoices] = useState<AssistChoices | null>(null);
  const [opened, setOpened] = useState(false);
  const [provider, setProvider] = useState("");
  const [projectId, setProjectId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const path = `/federation/computers/${encodeURIComponent(computer.id)}/assist`;
  const problem = computer.alerts.some((alert) => !alert.closedAt);

  async function open(): Promise<void> {
    setBusy(true); setError("");
    try {
      const data = await api(path) as AssistChoices;
      setChoices(data); setProvider(data.providers[0]?.id ?? ""); setOpened(true);
    } catch (caught) { setError(caught instanceof Error ? caught.message : t("채팅을 만들지 못했습니다.")); } finally { setBusy(false); }
  }

  async function start(): Promise<void> {
    setBusy(true); setError("");
    try {
      const data = await api(path, { method: "POST", body: JSON.stringify({ provider, projectId: projectId ? Number(projectId) : null }) });
      onStarted(Number(data.chatId));
    } catch (caught) { setError(caught instanceof Error ? caught.message : t("채팅을 만들지 못했습니다.")); setBusy(false); }
  }

  return <section className="computer-assist" aria-label={t("AI에게 맡기기")}>
    {!opened && <button type="button" className={problem ? "primary" : ""} disabled={busy || computer.state !== "online"} onClick={() => void open()}><Bot size={17} aria-hidden="true" />{t("AI에게 맡기기")}</button>}
    {!opened && computer.state !== "online" && <p className="muted">{t("컴퓨터가 응답해야 맡길 수 있습니다.")}</p>}
    {opened && choices && <>
      <label className="computer-alert-setting"><span>AI</span>
        <select value={provider} disabled={busy} onChange={(event) => setProvider(event.target.value)}>{choices.providers.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select>
      </label>
      <label className="computer-alert-setting"><span>{t("프로젝트")}</span>
        <select value={projectId} disabled={busy} onChange={(event) => setProjectId(event.target.value)}>
          <option value="">{t("프로젝트 없음")}</option>
          {choices.projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      <p className="muted">{t("이 컴퓨터의 상태, 프로세스 이름, 프로젝트 경로를 AI에게 보냅니다. 지우거나 끄기 전에는 먼저 물어보라고 시킵니다.")}</p>
      {computer.summary?.container && <p className="muted">{t("WAM이 컨테이너 안에 있어 AI도 컨테이너 안과 연결된 폴더만 볼 수 있습니다. 바깥 컴퓨터의 원인은 직접 확인할 명령으로 알려 줍니다.")}</p>}
      <button type="button" className="primary" disabled={busy || !provider} onClick={() => void start()}>{busy ? t("채팅을 여는 중") : t("채팅 시작")}</button>
    </>}
    {error && <div className="error" role="alert">{error}</div>}
  </section>;
}

// 이 WAM이 꺼졌을 때 대신 알려 줄 외부 감시를 연결한다(#274). 저장한 주소는 다시 보이지 않는다.
function HeartbeatForm({ heartbeat, onSave }: { heartbeat: HeartbeatStatus; onSave(url: string | null): Promise<void> }): React.ReactElement {
  const [editing, setEditing] = useState(false);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ago = agoLabel(heartbeat.lastSuccessAt);

  async function save(value: string | null): Promise<void> {
    setBusy(true); setError("");
    try { await onSave(value); setUrl(""); setEditing(false); } catch (caught) { setError(caught instanceof Error ? caught.message : t("저장하지 못했습니다.")); } finally { setBusy(false); }
  }

  return <section className="computer-heartbeat" aria-labelledby="computer-heartbeat-title">
    <h3 id="computer-heartbeat-title">{t("이 컴퓨터가 꺼졌을 때")}</h3>
    {heartbeat.configured
      ? <p className={heartbeat.error ? "level-danger" : ""}><b>{heartbeat.host}</b> · {heartbeat.error ? serverText({ errorText: heartbeat.error }) : ago ? t("신호 보냄 · {ago}", { ago }) : t("신호를 보내는 중")}</p>
      : <p className="muted">{t("이 컴퓨터가 꺼지면 WAM도 꺼져서 스스로 알리지 못합니다. Healthchecks.io 같은 외부 감시를 연결하면 1분마다 신호를 보내고, 끊기면 그 서비스가 알립니다.")}</p>}
    {editing || !heartbeat.configured
      ? <form onSubmit={(event) => { event.preventDefault(); void save(url); }}>
        <label><span>{t("감시 주소")}</span><input type="url" inputMode="url" autoComplete="off" spellCheck={false} placeholder="https://" value={url} disabled={busy} onChange={(event) => setUrl(event.target.value)} /></label>
        <div className="computer-heartbeat-actions"><button type="submit" className="primary" disabled={busy || !url.trim()}>{busy ? t("확인 중") : t("확인하고 연결")}</button>
          {heartbeat.configured && <button type="button" disabled={busy} onClick={() => { setEditing(false); setUrl(""); setError(""); }}>{t("취소")}</button>}</div>
        <p className="muted">{t("주소를 아는 사람은 가짜 신호를 보낼 수 있어 암호화해 저장하고 다시 보여 주지 않습니다.")}</p>
      </form>
      : <div className="computer-heartbeat-actions"><button type="button" disabled={busy} onClick={() => setEditing(true)}>{t("주소 바꾸기")}</button><button type="button" disabled={busy} onClick={() => void save(null)}>{t("연결 끊기")}</button></div>}
    {error && <div className="error" role="alert">{error}</div>}
  </section>;
}

// 카드를 눌렀을 때 보이는 자세한 값과 상시·수시 선택.
function ComputerDetail({ computer, channelReady, heartbeat, onHeartbeat, onClose, onChange, onOpenChat }: { computer: WatchedComputer; heartbeat: HeartbeatStatus | null; onHeartbeat(url: string | null): Promise<void>; channelReady: boolean; onClose(): void; onOpenChat(chatId: number): void; onChange(path: string, body: unknown): Promise<void> }): React.ReactElement {
  const dismiss = useDialogHistory(true, onClose, "computer-status");
  const [error, setError] = useState("");
  // 누른 선택을 바로 보이고, 저장하지 못하면 원래대로 되돌린다.
  const [pending, setPending] = useState<ComputerMode | null>(null);
  const [busy, setBusy] = useState(false);
  const local = computer.id === LOCAL_COMPUTER_ID;
  const { summary } = computer;
  const used = summary && memoryUsedPercent(summary.memory);

  async function choose(mode: ComputerMode): Promise<void> {
    setPending(mode);
    await save("", { mode });
    setPending(null);
  }

  async function save(path: string, body: unknown): Promise<void> {
    setBusy(true); setError("");
    try { await onChange(path, body); } catch (caught) { setError(caught instanceof Error ? caught.message : t("저장하지 못했습니다.")); } finally { setBusy(false); }
  }

  return createPortal(<div className="modal-backdrop" role="presentation">
    <section className="repository-project-dialog computer-detail" role="dialog" aria-modal="true" aria-labelledby="computer-detail-title">
      <header><h2 id="computer-detail-title">{computerName(computer)}</h2><button type="button" className="icon-button" aria-label={t("닫기")} onClick={() => dismiss()}><X size={18} aria-hidden="true" /></button></header>
      <div className="computer-detail-body">
        <p className="computer-detail-state">{stateLabel(computer)}</p>
        {!summary && <p className="muted">{missingReason(computer)}</p>}
        {canManage(computer) && <AssistForm computer={computer} onStarted={(chatId) => dismiss(() => onOpenChat(chatId))} />}
        {summary && <>
          <dl>
            <DetailRow label={t("측정 시각")}>{formatDate(new Date(summary.measuredAt), { dateStyle: "medium", timeStyle: "medium" })}</DetailRow>
            <DetailRow label="CPU">{percent(summary.cpu.percent)} · {t("{count}코어", { count: Math.round(summary.cpu.cores * 10) / 10 })}</DetailRow>
            <DetailRow label={t("메모리")}>{percent(used)} · {t("{total} 중 {free} 남음", { total: bytes(summary.memory.total), free: bytes(summary.memory.available) })}</DetailRow>
            <DetailRow label={t("켜진 시간")}>{summary.uptimeSeconds < 3_600 ? t("1시간 미만") : summary.uptimeSeconds < 86_400 ? t("{count}시간", { count: Math.floor(summary.uptimeSeconds / 3_600) }) : t("{count}일", { count: Math.floor(summary.uptimeSeconds / 86_400) })}</DetailRow>
            <DetailRow label={t("버전")}>{[summary.version, PLATFORMS[summary.platform] ?? summary.platform].filter(Boolean).join(" · ")}</DetailRow>
          </dl>
          {(summary.cpu.scope === "container" || summary.memory.scope === "container") && <p className="muted">{t("컨테이너 안에서 돌고 있어 CPU와 메모리는 이 컨테이너에 할당된 만큼을 기준으로 보여줍니다.")}</p>}
          {summary.limit && <p className="muted">{t("컨테이너의 몫: CPU {cores}코어 중 {cpu}, 메모리 {total} 중 {free} 남음", { cores: Math.round(summary.limit.cores * 10) / 10, cpu: percent(summary.limit.cpuPercent), total: bytes(summary.limit.memoryTotal), free: bytes(summary.limit.memoryAvailable) })}</p>}
          {summary.container && !summary.limit && summary.cpu.scope === "computer" && summary.memory.scope === "computer" && <p className="muted">{t("컨테이너 안에서 돌고 있지만 한도가 없어 컴퓨터 전체 값을 보여줍니다.")}</p>}
          <h3>{t("디스크")}</h3>
          {summary.disks.length === 0 && <p className="muted">{t("확인할 수 있는 디스크가 없습니다.")}</p>}
          <ul className="computer-disks">{summary.disks.map((disk) => <li key={disk.mount} className={diskLevel(disk.usePercent)}>
            <span title={disk.mount}>{disk.mount}</span><b>{percent(disk.usePercent)}</b>
            <div className="meter"><i style={{ width: `${disk.usePercent}%` }} /></div>
            <div className="computer-disk-foot"><small>{t("{total} 중 {used} 사용", { total: bytes(disk.size), used: bytes(disk.used) })}</small>
            <select aria-label={t("{mount} 알림 기준", { mount: disk.mount })} value={diskLimit(computer.limits, disk.mount)} disabled={busy} onChange={(event) => void save("/alerts", { disk: { mount: disk.mount, limit: Number(event.target.value) } })}>
              {DISK_LIMITS.map((limit) => <option key={limit} value={limit}>{limitLabel(limit)}</option>)}
            </select></div>
          </li>)}</ul>
        </>}
        {!canManage(computer) && computer.state === "online" && <ComputerScopeProvider value={computer.id}><section aria-label={SERVICES_LABEL}><HostServicesPanel readOnly /></section></ComputerScopeProvider>}
        <h3>{t("알림")}</h3>
        {!channelReady && <p className="muted">{t("알림을 받을 곳이 없습니다. 설정의 알림에서 앱 푸시나 Slack, ntfy를 켜 주세요.")}</p>}
        <label className="computer-alert-setting"><span>{t("점검할 때 멈추기")}</span>
          <select value="" disabled={busy} onChange={(event) => void save("/alerts", { muteHours: Number(event.target.value) })}>
            <option value="" disabled>{computer.mutedUntil ? t("{time}까지 멈춤", { time: untilTime(computer.mutedUntil) }) : t("알림 보내는 중")}</option>
            {computer.mutedUntil && <option value={0}>{t("다시 보내기")}</option>}
            {MUTE_HOURS.map((hours) => <option key={hours} value={hours}>{t("{count}시간 동안 멈추기", { count: hours })}</option>)}
          </select>
        </label>
        <label className="computer-alert-setting"><span>{t("메모리 부족")}</span>
          <select value={computer.limits.memory ? "on" : "off"} disabled={busy} onChange={(event) => void save("/alerts", { memory: event.target.value === "on" })}>
            <option value="on">{t("{percent}% 이하로 이어지면 알림", { percent: MEMORY_LOW_AVAILABLE_PERCENT })}</option>
            <option value="off">{t("알리지 않음")}</option>
          </select>
        </label>
        {computer.alerts.length > 0 && <ul className="computer-alerts" aria-label={t("최근 알림")}>{computer.alerts.map((alert) => <li key={alert.id}>
          <b className={alert.closedAt ? "" : `level-${alert.level}`}>{alertLabel(alert)}</b><small>{alert.closedAt ? t("{time} · 끝남", { time: shortTime(alert.openedAt) }) : t("{time}부터", { time: shortTime(alert.openedAt) })}</small>
        </li>)}</ul>}
        {local ? heartbeat && <HeartbeatForm heartbeat={heartbeat} onSave={onHeartbeat} /> : <><h3 id="computer-mode-title">{t("이 컴퓨터를 켜 두는 방식")}</h3>
        <div className="computer-modes" role="radiogroup" aria-labelledby="computer-mode-title">
          {(["always", "sometimes"] as const).map((mode) => <label key={mode}><input type="radio" name="computer-mode" checked={(pending ?? computer.mode) === mode} disabled={busy} onChange={() => void choose(mode)} />
            <span><b>{modeLabel(mode)}</b><small>{mode === "always" ? t("늘 켜 둡니다. 꺼지면 알립니다.") : t("껐다 켰다 합니다. 꺼져도 알리지 않습니다.")}</small></span></label>)}
        </div></>}
        {error && <div className="error" role="alert">{error}</div>}
      </div>
    </section>
  </div>, document.body);
}

// 모든 컴퓨터의 상태를 순서가 고정된 두 줄 카드로 보여준다(#271).
// onAccess는 서버가 새로 알게 된 컴퓨터별 권한을 목록의 주인에게 알린다(#275). focus는 알림을 눌러 들어왔을 때 바로 펼칠 컴퓨터다. onOpenChat의 null은 이 컴퓨터를 뜻한다.
export function ComputerStatusPanel({ revision = 0, focus, onFocused, onAccess, onOpenChat }: { revision?: number; focus?: string | null; onFocused?(): void; onAccess?(computers: Array<Pick<WatchedComputer, "id" | "access">>): void; onOpenChat(nodeId: string | null, chatId: number): void }): React.ReactElement | null {
  const [computers, setComputers] = useState<WatchedComputer[]>([]);
  const [channelReady, setChannelReady] = useState(true);
  const [heartbeat, setHeartbeat] = useState<HeartbeatStatus | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState("");
  const firstRevision = useRef(revision);
  // 설정을 바꾸기 시작하거나 끝낼 때마다 커진다. 그사이에 걸쳐 있던 조회는 바꾸기 전의 값일 수 있어 버린다.
  const changes = useRef(0);

  // 서버가 준 목록은 모두 여기로 받는다. 권한은 목록의 주인에게도 알린다.
  function receive(list: WatchedComputer[]): void { setComputers(list); onAccess?.(list); }

  useEffect(() => {
    let active = true;
    const load = async (ask: boolean): Promise<void> => {
      const before = changes.current;
      try {
        const data = await api(ask ? "/federation/computers/refresh" : "/federation/computers", ask ? { method: "POST" } : {});
        if (active && before === changes.current && Array.isArray(data.computers)) { receive(data.computers); setChannelReady(data.channelReady !== false); setHeartbeat(data.heartbeat ?? null); setError(""); }
      } catch (caught) {
        if (active) setError(caught instanceof Error ? caught.message : t("컴퓨터 상태를 불러오지 못했습니다."));
      }
    };
    // 처음에는 서버가 모아 둔 값을 바로 보이고, 새로고침을 누르면 지금 다시 묻는다.
    void load(revision !== firstRevision.current);
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void load(false); }, REFRESH_MS);
    return () => { active = false; window.clearInterval(timer); };
  }, [revision]);

  useEffect(() => {
    if (!focus || !computers.length) return;
    if (computers.some((computer) => computer.id === focus)) setSelected(focus);
    onFocused?.();
  }, [focus, computers.length]);

  // 설정을 바꾸는 요청은 모두 여기를 지난다.
  async function save(path: string, init: RequestInit): Promise<Awaited<ReturnType<typeof api>>> {
    changes.current += 1;
    try { return await api(path, init); } finally { changes.current += 1; }
  }

  async function change(id: string, path: string, body: unknown): Promise<void> {
    const data = await save(`/federation/computers/${encodeURIComponent(id)}${path}`, { method: "PUT", body: JSON.stringify(body) });
    if (Array.isArray(data.computers)) receive(data.computers);
  }

  // 주소를 저장하거나(문자열) 연결을 끊는다(null).
  async function changeHeartbeat(url: string | null): Promise<void> {
    const data = await save("/federation/heartbeat", url === null ? { method: "DELETE" } : { method: "PUT", body: JSON.stringify({ url }) });
    setHeartbeat(data.heartbeat ?? null);
  }

  const current = computers.find((computer) => computer.id === selected);
  if (!computers.length && !error) return null;
  return <section className="computer-status" aria-label={t("전체 현황")}>
    <h3>{t("전체 현황")}</h3>
    {error && <div className="global-error" role="alert">{error}</div>}
    {heartbeat?.error && <button type="button" className="computer-heartbeat-warning" onClick={() => setSelected(LOCAL_COMPUTER_ID)}>{t("외부 감시에 신호를 보내지 못하고 있습니다. 곧 꺼졌다는 알림이 올 수 있습니다.")}</button>}
    <div className="computer-status-grid">{computers.map((computer) => {
      const { summary } = computer;
      const disk = summary && fullestDisk(summary.disks);
      const used = summary && memoryUsedPercent(summary.memory);
      return <button type="button" key={computer.id} className={`computer-status-card ${computer.state}`} onClick={() => setSelected(computer.id)}>
        <span className="computer-status-top"><i aria-hidden="true" /><b title={computerName(computer)}>{computerName(computer)}</b><small>{computer.mutedUntil ? t("알림 멈춤") : modeLabel(computer.mode)}</small><em>{stateLabel(computer)}</em></span>
        <span className="computer-status-values">{summary
          ? <><Metric label="CPU" value={percent(summary.cpu.percent)} level="" /><Metric label={t("메모리")} value={percent(used)} level={memoryLevel(used)} /><Metric label={t("디스크")} value={percent(disk?.usePercent ?? null)} level={disk ? diskLevel(disk.usePercent) : ""} /></>
          : <span className="muted">{computer.state === "checking" ? t("확인 중") : t("확인 불가")}</span>}</span>
      </button>;
    })}</div>
    {current && <ComputerDetail key={current.id} heartbeat={heartbeat} onHeartbeat={changeHeartbeat} computer={current} onClose={() => setSelected(null)} onOpenChat={(chatId) => onOpenChat(current.id === LOCAL_COMPUTER_ID ? null : current.id, chatId)} channelReady={channelReady} onChange={(path, body) => change(current.id, path, body)} />}
  </section>;
}
