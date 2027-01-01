import React, { useEffect, useMemo, useRef, useState } from "react";
import { HISTORY_POINTS, HISTORY_STEP_MS, parseHostServices, type HistoryPoint, type HostContainer, type HostServices, type HostTarget, type OpenPort, type ProtectReason, type RestartRecord, type TargetLogs, type TargetState, type ToolReport } from "../../../shared/host-services";
import { ApiError } from "../../api";
import { useComputerApi } from "../../computer-scope";
import { createClientUuid } from "../../lib/client-uuid";
import { formatDate, serverText, t } from "../../lib/i18n";
import { useComputerData } from "./use-computer-data";
import "./computer-manage.css";
import "./host-services.css";

export const SERVICES_LABEL = t("도커·서비스");
const REFRESH_MS = 15_000;
const HISTORY_REFRESH_MS = 60_000;
const RESTART_REFRESH_MS = 2_000;
const SHOWN_CHOICES = 30;
const STATES: Record<TargetState, string> = { running: t("실행 중"), changing: t("바뀌는 중"), stopped: t("멈춤"), failed: t("문제 있음"), missing: t("찾을 수 없음"), unknown: t("확인 불가") };
const MANAGERS: Record<string, string> = { systemd: "systemd", launchd: "launchd", windows: t("윈도우 서비스") };

const BLOCKED: Record<ProtectReason, string> = { wam: t("WAM 자신이라 재시작할 수 없습니다."), connection: t("WAM에 접속하는 데 쓰는 것이라 재시작할 수 없습니다."), system: t("컴퓨터가 도는 데 필요한 것이라 재시작할 수 없습니다."), unsure: t("WAM이 이 안에서 도는지 확인하지 못해 재시작할 수 없습니다.") };

const clock = (at: number): string => formatDate(at, { hour: "numeric", minute: "2-digit" });
const errorText = (caught: unknown): string => (caught instanceof Error ? caught.message : t("불러오지 못했습니다."));

// 도구를 쓰지 못하는 이유. 없음, 꺼짐, 권한 없음을 나눠 적는다.
function toolReason(name: string, report: ToolReport<HostTarget>): string {
  if (report.state === "none") return t("{name}: 이 컴퓨터에 없습니다.", { name });
  if (report.state === "off") return t("{name}: 설치돼 있지만 꺼져 있습니다.", { name });
  if (report.state === "denied") return t("{name}: WAM을 실행하는 계정에 볼 권한이 없습니다.", { name });
  return report.error ? t("{name}: 상태를 읽지 못했습니다. {error}", { name, error: report.error }) : t("{name}: 제때 답하지 않아 상태를 읽지 못했습니다.", { name });
}

// 값이 이어진 구간마다 선을 하나씩 만든다. 꺼져 있던 시간은 잇지 않고 비운다.
export function trendPaths(points: HistoryPoint[], key: "cpu" | "memory" | "disk", start: number): string[] {
  const paths: string[] = []; let last = -Infinity;
  for (const point of points) {
    const value = point[key];
    if (value === null || point.at < start) continue;
    const spot = `${((point.at - start) / HISTORY_STEP_MS).toFixed(0)} ${(100 - value).toFixed(1)}`;
    // 하나뿐인 값도 점으로 보이게 제자리 선을 붙인다.
    if (point.at - last > HISTORY_STEP_MS || !paths.length) paths.push(`M${spot}h0`);
    else paths[paths.length - 1] += `L${spot}`;
    last = point.at;
  }
  return paths;
}

// 지난 24시간의 사용률 세 줄. 짚은 시각의 값을 셋이 함께 보여 준다.
function Trends({ points, now }: { points: HistoryPoint[]; now: number }): React.ReactElement {
  const start = Math.floor(now / HISTORY_STEP_MS) * HISTORY_STEP_MS - HISTORY_POINTS * HISTORY_STEP_MS;
  const [at, setAt] = useState<number | null>(null);
  const picked = at === null ? undefined : points.find((point) => point.at === at);
  const last = points.at(-1);
  const metrics = [["cpu", "CPU"], ["memory", t("메모리")], ["disk", t("디스크")]] as const;

  // 손가락이나 마우스에 가장 가까운 기록을 고른다.
  function point(event: React.PointerEvent<HTMLElement>): void {
    const box = event.currentTarget.getBoundingClientRect();
    const target = start + ((event.clientX - box.left) / box.width) * HISTORY_POINTS * HISTORY_STEP_MS;
    setAt(points.reduce((best, item) => (Math.abs(item.at - target) < Math.abs(best - target) ? item.at : best), points[0].at));
  }

  function move(event: React.KeyboardEvent): void {
    const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (!step) return;
    event.preventDefault();
    const index = picked ? points.indexOf(picked) + step : points.length - 1;
    setAt(points[Math.min(points.length - 1, Math.max(0, index))].at);
  }

  return <div className="host-trends">
    <p className="muted" aria-live="polite">{picked ? t("{time}의 값", { time: clock(picked.at) }) : t("지금까지의 마지막 값. 그래프를 짚으면 그때의 값이 보입니다.")}</p>
    {metrics.map(([key, label]) => {
      const values = points.map((item) => item[key]).filter((value): value is number => value !== null);
      const value = (picked ?? last)?.[key] ?? null;
      const top = values.length ? Math.max(...values) : null;
      const show = (number: number | null): string => (number === null ? "–" : `${Math.round(number)}%`);
      return <div className="host-trend" key={key}>
        <div><b>{label}</b><span>{show(value)}<small>{t("최고 {value}", { value: show(top) })}</small></span></div>
        <div className="host-trend-plot" role="img" tabIndex={0} aria-label={t("{name} 24시간: 지금 {value}, 최고 {top}", { name: label, value: show(last?.[key] ?? null), top: show(top) })}
          onPointerMove={point} onPointerDown={point} onPointerLeave={() => setAt(null)} onKeyDown={move} onBlur={() => setAt(null)}>
          <svg viewBox={`0 0 ${HISTORY_POINTS} 100`} preserveAspectRatio="none" aria-hidden="true">
            <path className="grid" d={`M0 0H${HISTORY_POINTS}M0 50H${HISTORY_POINTS}M0 100H${HISTORY_POINTS}`} />
            {trendPaths(points, key, start).map((path) => <path className="line" key={path.slice(0, 12)} d={path} />)}
          </svg>
          {picked && <i style={{ left: `${((picked.at - start) / HISTORY_STEP_MS / HISTORY_POINTS) * 100}%` }} aria-hidden="true" />}
        </div>
      </div>;
    })}
    <div className="host-trend-axis" aria-hidden="true"><small>{clock(start)}</small><small>{clock(start + (HISTORY_POINTS / 2) * HISTORY_STEP_MS)}</small><small>{t("지금")}</small></div>
  </div>;
}

function TrendSection(): React.ReactElement {
  const { data, error } = useComputerData<{ points?: HistoryPoint[] }>("/system/services/history", HISTORY_REFRESH_MS);
  const points = useMemo(() => (Array.isArray(data?.points) ? data.points : []), [data]);
  return <section className="computer-manage-block"><h3>{t("24시간 흐름")}</h3>
    {error && <p className="error-text" role="alert">{error}</p>}
    {data && !points.length && <p className="muted">{t("5분마다 하나씩 모읍니다. 잠시 뒤 다시 보세요.")}</p>}
    {points.length > 0 && <Trends points={points} now={Date.now()} />}
  </section>;
}

// 고른 대상의 최근 로그 100줄. 열 때마다 새로 읽고 어디에도 저장하지 않는다.
function TargetLog({ target }: { target: HostTarget }): React.ReactElement {
  const { data, error, reload } = useComputerData<TargetLogs>(`/system/services/logs?kind=${target.kind}&name=${encodeURIComponent(target.name)}`, null);
  const view = useRef<HTMLPreElement>(null);
  // 새로 읽었을 때만 마지막 줄로 내린다.
  useEffect(() => { if (view.current) view.current.scrollTop = view.current.scrollHeight; }, [data]);
  const text = data && (data.lines?.join("\n") || (data.note && serverText({ errorText: data.note })) || t("아직 남긴 로그가 없습니다."));
  return <div className="host-log">
    {error ? <p className="error-text" role="alert">{error}</p> : <pre className="computer-terminal-screen" role="log" tabIndex={0} aria-label={t("{name} 로그", { name: target.title })} ref={view}>{text ?? t("불러오는 중…")}</pre>}
    <div><small className="muted">{t("알아볼 수 있는 비밀값은 가렸고, 이 내용은 저장하지 않습니다.")}</small><button type="button" onClick={reload}>{t("다시 읽기")}</button></div>
  </div>;
}

// 마지막 재시작의 결과. 답이 끊긴 것은 성공이나 실패로 적지 않는다.
function restartLabel({ state, error, startedAt, finishedAt }: RestartRecord): string {
  const time = clock(Date.parse(finishedAt ?? startedAt));
  if (state === "running") return t("재시작하는 중");
  if (state === "done") return t("{time}에 재시작함", { time });
  if (state === "denied") return t("재시작하지 못했습니다. WAM을 실행하는 계정에 권한이 없습니다.");
  if (state === "failed") return t("{time}에 재시작하지 못함: {error}", { time, error: error || t("이유를 알 수 없음") });
  return t("재시작 결과 미확인 · {time}", { time });
}

// 등록한 대상 하나를 재시작한다. 보낸 요청의 답이 끊기면 같은 번호로 결과를 다시 읽고, 다시 눌러도 같은 번호라 한 번만 실행된다.
function RestartControl({ target, readOnly, reload }: { target: HostTarget; readOnly: boolean; reload(): void }): React.ReactElement | null {
  const api = useComputerApi();
  const [asking, setAsking] = useState(false);
  const [sending, setSending] = useState(false);
  const [lost, setLost] = useState(false);
  const [error, setError] = useState("");
  const request = useRef("");
  const { allowed = false, last = null } = target.restart ?? {};
  // 잃어버린 줄 알았던 요청이 기록에 있으면 그 결과를 쓴다.
  const missing = lost && last?.id !== request.current;
  const running = last?.state === "running";

  async function send(): Promise<void> {
    if (sending) return;
    setSending(true); setError("");
    if (!missing) request.current = createClientUuid();
    try {
      await api("/system/services/restart", { method: "POST", body: JSON.stringify({ id: request.current, kind: target.kind, name: target.name }) });
      setLost(false); setAsking(false);
    } catch (caught) {
      // 이 답들은 실행하기 전에 거절한 것이다. 메인이 중계하다 답을 놓치면 400으로 오므로 그 밖에는 실행됐는지 알 수 없다.
      const refused = caught instanceof ApiError && [401, 403, 404, 409, 426].includes(caught.status);
      // 다시 보낸 것이 거절돼도 앞서 답이 끊긴 요청은 여전히 모르는 채다.
      setLost(missing || !refused); setAsking(false); setError(refused ? errorText(caught) : "");
    } finally { setSending(false); reload(); }
  }

  if (!target.restart || (!allowed && !last && !error)) return null;
  const unknown = missing || last?.state === "unknown";
  return <div className="host-restart">
    {(missing || last) && <p role="status" className={unknown || last?.state === "failed" || last?.state === "denied" ? "host-restart-problem" : "muted"}>{missing ? t("재시작 결과 미확인. 요청이 도착했는지 확인하지 못했습니다.") : restartLabel(last!)}</p>}
    {error && <p className="error-text" role="alert">{error}</p>}
    {unknown && <button type="button" onClick={reload}>{t("지금 상태 다시 읽기")}</button>}
    {allowed && !readOnly && !asking && <button type="button" disabled={running || sending} aria-label={t("{name} 재시작", { name: target.title })} onClick={() => { setError(""); setAsking(true); }}>{t("재시작")}</button>}
    {asking && <div role="group" aria-label={t("{name} 재시작 확인", { name: target.title })}><span>{t("잠시 멈췄다가 다시 켜집니다. 재시작할까요?")}</span>
      <button type="button" className="danger" disabled={sending} onClick={() => void send()}>{sending ? t("보내는 중") : t("재시작하기")}</button><button type="button" disabled={sending} onClick={() => setAsking(false)}>{t("취소")}</button></div>}
  </div>;
}

// 재시작해도 되는 대상을 고른다. 보기를 허용한 것만으로는 아무것도 재시작할 수 없다(#277).
function RestartTargets({ targets, busy, onAllow }: { targets: HostTarget[]; busy: boolean; onAllow(target: HostTarget, allowed: boolean): void }): React.ReactElement | null {
  const known = targets.filter((item) => item.restart && item.state !== "missing");
  const count = known.filter((item) => item.restart!.allowed).length;
  if (!known.length) return null;
  return <details className="computer-manage-block host-ports"><summary>{t("재시작할 대상 등록")}<small>{t("{count}개", { count })}</small></summary>
    <p>{t("등록한 것만 이 화면에서 재시작할 수 있습니다. 멈춰도 괜찮은 것만 고르세요.")}</p>
    <p className="host-restart-notice">{t("이 등록은 WAM의 재시작 단추에만 적용됩니다. 같은 계정에서 도는 채팅과 터미널은 등록하지 않은 것도 재시작할 수 있습니다.")}</p>
    <ul className="computer-manage-list">{known.map((item) => <li key={`${item.kind} ${item.name}`}><label className="host-restart-choice">
      <input type="checkbox" checked={item.restart!.allowed} disabled={busy || item.restart!.blocked !== null} onChange={(event) => onAllow(item, event.target.checked)} />
      <span><b>{item.title}</b><small>{item.restart!.blocked ? BLOCKED[item.restart!.blocked] ?? BLOCKED.unsure : item.kind === "container" ? t("컨테이너") : t("서비스")}</small></span>
    </label></li>)}</ul>
  </details>;
}

// 컨테이너나 서비스 한 줄. 이름을 앞세우고 상태는 색과 글로 함께 보인다.
function TargetRow({ target, readOnly, reload, children, actions }: { target: HostTarget; readOnly: boolean; reload(): void; children?: React.ReactNode; actions?: React.ReactNode }): React.ReactElement {
  const [opened, setOpened] = useState(false);
  return <li>
    <div className="computer-manage-row">
      <span><b>{target.title}</b><small><em className={`host-state ${target.state}`}><i aria-hidden="true" />{STATES[target.state] ?? STATES.unknown}</em>{target.detail && ` · ${target.detail}`}</small>{children}</span>
      <div>{target.state !== "missing" && <button type="button" aria-expanded={opened} aria-label={opened ? t("{name} 로그 접기", { name: target.title }) : t("{name} 로그 보기", { name: target.title })} onClick={() => setOpened(!opened)}>{opened ? t("로그 접기") : t("로그")}</button>}{actions}</div>
    </div>
    <RestartControl target={target} readOnly={readOnly} reload={reload} />
    {opened && <TargetLog target={target} />}
  </li>;
}

// 컨테이너를 Compose 묶음별로 보여 준다.
function DockerSection({ report, readOnly, reload }: { report: ToolReport<HostContainer>; readOnly: boolean; reload(): void }): React.ReactElement {
  const groups = new Map<string, HostContainer[]>();
  for (const item of report.items) groups.set(item.project ?? "", [...(groups.get(item.project ?? "") ?? []), item]);
  const running = (items: HostContainer[]): string => t("{total}개 중 {running}개 실행 중", { total: items.length, running: items.filter((item) => item.state === "running").length });
  return <section className="computer-manage-block"><h3>{t("도커")}</h3>
    {report.state !== "ok" && <p className="muted">{toolReason(t("도커"), report)}</p>}
    {report.state === "ok" && !report.items.length && <p className="muted">{t("컨테이너가 없습니다.")}</p>}
    {[...groups].map(([project, items]) => <div className="host-group" key={project}>
      <h4>{project ? t("Compose 묶음 {name}", { name: project }) : t("묶음 없는 컨테이너")}<small>{running(items)}</small></h4>
      <ul className="computer-manage-list">{items.map((item) => <TargetRow key={item.name} target={item} readOnly={readOnly} reload={reload}>
        <small>{item.image}</small>
        {item.ports.length > 0 && <small>{t("열린 포트 {ports}", { ports: item.ports.join(", ") })}</small>}
      </TargetRow>)}</ul>
    </div>)}
  </section>;
}

// 이 컴퓨터의 서비스에서 찾아 등록한다.
function ServicePicker({ watched, onAdd, busy }: { watched: HostTarget[]; onAdd(name: string): void; busy: boolean }): React.ReactElement {
  const { data, error } = useComputerData<ToolReport<HostTarget>>("/system/services/available", null);
  const [search, setSearch] = useState("");
  const words = search.trim().toLowerCase();
  const choices = (data?.items ?? []).filter((item) => !watched.some((entry) => entry.name === item.name) && `${item.name} ${item.title}`.toLowerCase().includes(words));
  return <div className="host-picker">
    <input type="search" aria-label={t("등록할 서비스 찾기")} placeholder={t("서비스 이름")} value={search} onChange={(event) => setSearch(event.target.value)} />
    {error && <p className="error-text" role="alert">{error}</p>}
    {!data && !error && <p className="muted">{t("불러오는 중…")}</p>}
    {data && !choices.length && <p className="muted">{t("찾는 서비스가 없습니다.")}</p>}
    <ul className="computer-manage-list">{choices.slice(0, SHOWN_CHOICES).map((item) => <li key={item.name}><div className="computer-manage-row">
      <span><b>{item.title}</b><small>{[item.title === item.name ? "" : item.name, STATES[item.state] ?? STATES.unknown].filter(Boolean).join(" · ")}</small></span>
      <div><button type="button" disabled={busy} aria-label={t("{name} 등록", { name: item.title })} onClick={() => onAdd(item.name)}>{t("등록")}</button></div>
    </div></li>)}</ul>
    {choices.length > SHOWN_CHOICES && <p className="muted">{t("{count}개가 더 있습니다. 이름으로 찾아 주세요.", { count: choices.length - SHOWN_CHOICES })}</p>}
  </div>;
}

function ServiceSection({ data, readOnly, busy, reload, onWatch }: { data: HostServices["services"]; readOnly: boolean; busy: boolean; reload(): void; onWatch(name: string, watched: boolean): void }): React.ReactElement {
  const [picking, setPicking] = useState(false);
  const usable = data.state === "ok" || data.items.length > 0;
  return <section className="computer-manage-block"><h3>{t("서비스")}</h3>
    {data.state !== "ok" && <p className="muted">{data.manager ? toolReason(MANAGERS[data.manager] ?? data.manager, data) : t("이 운영체제의 서비스는 아직 볼 수 없습니다.")}</p>}
    {usable && !data.items.length && <p className="muted">{t("지켜볼 서비스를 등록하면 상태와 로그가 보입니다.")}</p>}
    <ul className="computer-manage-list">{data.items.map((item) => <TargetRow key={item.name} target={item} readOnly={readOnly} reload={reload}
      actions={!readOnly && <button type="button" disabled={busy} aria-label={t("{name} 목록에서 빼기", { name: item.title })} onClick={() => onWatch(item.name, false)}>{t("빼기")}</button>}>
      {item.title !== item.name && <small>{item.name}</small>}
    </TargetRow>)}</ul>
    {!readOnly && data.state === "ok" && <button type="button" aria-expanded={picking} onClick={() => setPicking(!picking)}>{picking ? t("등록 닫기") : t("서비스 등록")}</button>}
    {picking && !readOnly && <ServicePicker watched={data.items} busy={busy} onAdd={(name) => onWatch(name, true)} />}
  </section>;
}

function PortSection({ ports }: { ports: OpenPort[] | null }): React.ReactElement {
  const groups = [[t("다른 기기에서도 접속"), (ports ?? []).filter((item) => item.outside)], [t("이 컴퓨터에서만 접속"), (ports ?? []).filter((item) => !item.outside)]] as const;
  return <section className="computer-manage-block"><h3>{t("열린 포트")}</h3>
    {!ports && <p className="muted">{t("열린 포트를 확인하지 못했습니다.")}</p>}
    {ports && !ports.length && <p className="muted">{t("열린 포트가 없습니다.")}</p>}
    {groups.map(([label, items]) => items.length > 0 && <details key={label} className="host-ports" open={items.length <= 12}><summary>{label}<small>{t("{count}개", { count: items.length })}</small></summary>
      <ul>{items.map((item) => <li key={item.port}><b>{item.port}</b>{item.process && <small>{item.process}</small>}</li>)}</ul>
    </details>)}
    {ports && ports.length > 0 && <p className="muted">{t("방화벽이 막는지는 반영하지 않았습니다.")}</p>}
  </section>;
}

// 컴퓨터 한 대의 24시간 흐름, 컨테이너, 등록한 서비스, 열린 포트(#276)와 등록한 대상의 재시작(#277). 그 컴퓨터에서 허용해야 보인다.
export function HostServicesPanel({ readOnly = false }: { readOnly?: boolean }): React.ReactElement {
  const api = useComputerApi();
  const [restarting, setRestarting] = useState(false);
  const { data: raw, error, reload } = useComputerData<unknown>("/system/services", restarting ? RESTART_REFRESH_MS : REFRESH_MS);
  const data = useMemo(() => parseHostServices(raw), [raw]);
  const targets = useMemo((): HostTarget[] => (data ? [...data.docker.items, ...data.services.items] : []), [data]);
  // 재시작하는 동안에는 결과를 자주 확인한다.
  useEffect(() => { setRestarting(targets.some((item) => item.restart?.last?.state === "running")); }, [targets]);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const working = useRef(false);

  // 설정을 바꾸고 바뀐 상태를 다시 읽는다.
  async function change(path: string, body: unknown): Promise<void> {
    if (working.current) return;
    working.current = true; setBusy(true); setStatus("");
    try { await api(path, { method: "PUT", body: JSON.stringify(body) }); reload(); } catch (caught) { setStatus(errorText(caught)); } finally { working.current = false; setBusy(false); }
  }

  if (!data) return error ? <p className="error-text" role="alert">{error}</p> : <p className="muted">{t("불러오는 중…")}</p>;
  if (!data.enabled) return <section className="computer-manage-block"><h3>{SERVICES_LABEL}</h3>
    <p className="muted">{t("컨테이너, 서비스, 열린 포트와 최근 로그, 24시간 사용률을 볼 수 있습니다. 허용하면 이 컴퓨터에 연결된 메인에서도 보입니다.")}</p>
    {readOnly ? <p className="muted">{t("그 컴퓨터의 WAM에서 허용해야 보입니다.")}</p> : <button type="button" className="primary" disabled={busy} onClick={() => void change("/system/services/settings", { enabled: true })}>{t("이 컴퓨터에서 허용")}</button>}
    {status && <p className="error-text" role="alert">{status}</p>}
  </section>;
  return <>
    {(error || status) && <p className="error-text" role="alert">{status || error}</p>}
    {data.container && <p className="muted">{t("WAM이 컨테이너 안에 있어 서비스와 포트는 컨테이너 안의 것만 보입니다. 바깥 컴퓨터의 것은 볼 수 없습니다.")}</p>}
    <TrendSection />
    <DockerSection report={data.docker} readOnly={readOnly} reload={reload} />
    <ServiceSection data={data.services} readOnly={readOnly} busy={busy} reload={reload} onWatch={(name, watched) => void change("/system/services/watched", { name, watched })} />
    {!readOnly && <RestartTargets targets={targets} busy={busy} onAllow={({ kind, name }, allowed) => void change("/system/services/restart-targets", { kind, name, allowed })} />}
    <PortSection ports={data.ports} />
    {!readOnly && <div className="computer-manage-links"><span>{t("끄면 모아 둔 24시간 흐름도 지웁니다.")}</span><button type="button" disabled={busy} onClick={() => void change("/system/services/settings", { enabled: false })}>{t("보기 끄기")}</button></div>}
  </>;
}
