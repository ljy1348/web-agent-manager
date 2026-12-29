import React, { useCallback, useEffect, useState } from "react";
import { Download, RefreshCw, ShieldAlert } from "lucide-react";
import { UPDATE_REQUIRED_EVENT } from "../api";
import { useComputerApi, useComputerScope } from "../computer-scope";
import type { Json } from "../types";

const KIND_LABEL: Record<string, { title: string; note: string }> = {
  patch: { title: "패치", note: "쓰던 버전대를 유지하고 문제만 고칩니다." },
  minor: { title: "마이너", note: "새 기능과 바뀐 동작이 함께 들어옵니다." },
  major: { title: "메이저", note: "크게 바뀌므로 변경 내역을 먼저 확인하세요." },
};
const STEP_LABEL: Record<string, string> = { download: "내려받는 중…", install: "설치하는 중… 몇 분 걸릴 수 있습니다.", wait: "설치 준비를 마쳤습니다. 진행 중인 작업이 끝나면 다시 시작합니다.", restart: "다시 시작하는 중…" };

// 업데이트 상태를 읽고, 설치하는 동안에는 자주 확인하다가 새 버전으로 바뀌면 화면을 새로 연다.
export function useAppUpdate(active: boolean): { status: Json | null; setStatus(value: Json): void; reload(): Promise<void> } {
  const api = useComputerApi();
  const [status, setStatus] = useState<Json | null>(null);
  const scope = useComputerScope();
  const installing = Boolean(status?.progress);
  const reload = useCallback(async () => {
    const next = await api("/admin/updates");
    setStatus((previous) => {
      // 다른 컴퓨터가 새 버전이 된 것은 이 화면과 상관없다.
      if (!scope && previous && previous.current !== next.current) window.location.reload();
      return next;
    });
  }, [api, scope]);
  useEffect(() => {
    if (!active) { setStatus(null); return; }
    const load = (): void => { void reload().catch(() => undefined); };
    load();
    const timer = setInterval(load, installing ? 2_000 : 10 * 60_000);
    window.addEventListener(UPDATE_REQUIRED_EVENT, load);
    return () => { clearInterval(timer); window.removeEventListener(UPDATE_REQUIRED_EVENT, load); };
  }, [active, installing, reload]);
  return { status, setStatus, reload };
}

// 스스로 교체할 수 없는 설치 방식의 업데이트 방법.
function ManualGuide({ status }: { status: Json }): React.ReactElement {
  const guide = status.installKind === "docker" ? <>서버에서 저장소를 새 버전으로 받은 뒤 <code>docker compose up -d --build</code>를 실행하세요.</>
    : status.installKind === "desktop" ? <>아래 링크에서 새 설치 파일을 받아 설치하세요. 설정과 채팅은 유지됩니다.</>
    : status.installKind === "source" ? <>서버에서 새 버전의 소스를 받은 뒤 <code>npm ci</code>와 <code>npm run build</code>를 실행하고 다시 시작하세요.</>
    : <>아래 링크에서 새 압축 파일을 받아 설치 폴더에 덮어 풀고 설치 스크립트를 다시 실행하세요. 다음부터는 여기서 바로 설치할 수 있습니다.</>;
  return <p className="app-update-guide">{guide}</p>;
}

// 패치·마이너·메이저 가운데 설치할 버전을 고른다.
function UpdateChoices({ status, admin, onStatus }: { status: Json; admin: boolean; onStatus(value: Json): void }): React.ReactElement | null {
  const api = useComputerApi();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  if (!status.choices?.length) return null;
  // 고른 버전의 설치를 시작한다. 이후 진행 상태는 주기 조회로 받는다.
  async function install(version: string): Promise<void> {
    if (status.busy && status.restartStopsChats && !window.confirm("작업 중인 채팅이 있습니다. 지금 설치하면 그 작업이 중단됩니다. 설치할까요?")) return;
    setBusy(true); setError("");
    try { onStatus(await api("/admin/updates/install", { method: "POST", body: JSON.stringify({ version }) })); }
    catch (caught: any) { setError(caught?.message || "업데이트를 시작하지 못했습니다."); }
    finally { setBusy(false); }
  }
  return <>
    <ul className="app-update-choices">{status.choices.map((choice: Json) => <li key={choice.version}>
      <div><strong>v{choice.version}</strong> <span className="app-update-kind">{KIND_LABEL[choice.kind]?.title}</span><small>{KIND_LABEL[choice.kind]?.note}</small>
        <a href={`${status.releasesUrl}/tag/v${choice.version}`} target="_blank" rel="noreferrer">변경 내역</a></div>
      {admin && status.canInstall && <button type="button" className="primary" disabled={busy || Boolean(status.progress)} onClick={() => void install(choice.version)}><Download size={15} aria-hidden="true" /> 설치</button>}
    </li>)}</ul>
    {admin && status.canInstall && <p className="muted">{status.installKind === "desktop" ? "설치하면 앱이 꺼졌다가 새 버전으로 다시 열립니다." : "설치하면 서버가 다시 시작됩니다."} {status.restartStopsChats ? "실행 중인 채팅도 꺼지며, 다시 열어 이어갈 수 있습니다." : "실행 중인 채팅은 유지됩니다."}</p>}
    {admin && !status.canInstall && <><ManualGuide status={status} /><a href={status.releasesUrl} target="_blank" rel="noreferrer">설치 파일 받기</a></>}
    {status.progress && <p className="app-update-progress" role="status">v{status.progress.version} {STEP_LABEL[status.progress.step]}</p>}
    {(error || status.installError) && <p className="error-text" role="alert">{error || status.installError}</p>}
    {!status.progress && status.lastResult && !status.lastResult.ok && <p className="error-text">지난 업데이트(v{status.lastResult.to}) 실패: {status.lastResult.error}</p>}
  </>;
}

// 필수 업데이트가 있으면 다른 화면 대신 보여준다. 닫을 수 없다.
export function RequiredUpdateScreen({ status, admin, onStatus, onLogout }: { status: Json; admin: boolean; onStatus(value: Json): void; onLogout(): void }): React.ReactElement {
  const patch = status.choices.some((choice: Json) => choice.kind === "patch");
  return <main className="app-update-required"><section className="card" aria-labelledby="app-update-title">
    <h1 id="app-update-title"><ShieldAlert size={22} aria-hidden="true" /> 필수 업데이트가 있습니다</h1>
    <p>지금 버전 v{status.current}에 치명적인 문제가 있어, 업데이트해야 계속 사용할 수 있습니다. 이미 실행 중인 작업은 계속 진행됩니다.</p>
    <ul className="app-update-reasons">{status.advisories.map((item: Json) => <li key={item.id}>{item.title}</li>)}</ul>
    <p>{patch
      ? status.choices.length > 1 ? "쓰던 버전대의 패치만 설치해도 되고, 새 버전으로 올려도 됩니다." : "쓰던 버전대의 패치로 해결됩니다."
      : "쓰던 버전대에는 고친 패치가 없어 아래 버전으로 올려야 합니다."}</p>
    {!admin && <p>관리자에게 업데이트를 요청하세요.</p>}
    <UpdateChoices status={status} admin={admin} onStatus={onStatus} />
    <div className="app-update-footer"><button type="button" onClick={onLogout}>로그아웃</button></div>
  </section></main>;
}

// 설정 화면에서 새 버전을 확인하고 자동 패치를 켠다.
export function AppUpdateCard(): React.ReactElement {
  const api = useComputerApi();
  const { status, setStatus } = useAppUpdate(true);
  const [message, setMessage] = useState("");
  const [checking, setChecking] = useState(false);
  async function check(): Promise<void> {
    setChecking(true); setMessage("");
    try { setStatus(await api("/admin/updates/check", { method: "POST" })); }
    catch (error: any) { setMessage(error?.message || "확인하지 못했습니다."); }
    finally { setChecking(false); }
  }
  async function toggle(autoPatch: boolean): Promise<void> {
    setMessage("");
    try { setStatus(await api("/admin/updates/settings", { method: "PUT", body: JSON.stringify({ autoPatch }) })); setMessage("저장했습니다."); }
    catch (error: any) { setMessage(error?.message || "저장하지 못했습니다."); }
  }
  if (!status) return <article className="card"><div className="card-top">앱 업데이트</div><p className="muted">불러오는 중…</p></article>;
  return <article className="card app-update-card"><div className="card-top">앱 업데이트</div>
    <p>현재 버전 <strong>v{status.current}</strong></p>
    {!status.enabled ? <p className="muted">서버 설정에서 업데이트 확인을 꺼 두었습니다.</p> : <>
      {status.choices.length ? <UpdateChoices status={status} admin onStatus={setStatus} />
        : <p className="muted">{status.checkedAt ? "최신 버전을 쓰고 있습니다." : "아직 확인하지 않았습니다."}</p>}
      <label className="idle-toggle"><input type="checkbox" checked={status.autoPatch} disabled={!status.canInstall && !status.autoPatch} onChange={(event) => void toggle(event.target.checked)} />패치 버전 자동 업데이트</label>
      <p className="muted idle-note">{status.canInstall
        ? "같은 버전대의 패치만, 작업 중인 채팅이 없을 때 설치하고 다시 시작합니다. 마이너·메이저는 직접 고릅니다."
        : "이 설치 방식은 자동으로 설치할 수 없어 새 버전만 알려 줍니다."}</p>
      <div className="slack-settings-actions"><button type="button" disabled={checking} onClick={() => void check()}><RefreshCw size={15} aria-hidden="true" /> {checking ? "확인 중…" : "지금 확인"}</button></div>
      {status.checkError && <p className="error-text">{status.checkError}</p>}
    </>}
    {message && <span className="attachment-status" role="status">{message}</span>}
  </article>;
}
