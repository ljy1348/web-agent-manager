import React, { useCallback, useEffect, useState } from "react";
import { Download, RefreshCw, ShieldAlert } from "lucide-react";
import { UPDATE_REQUIRED_EVENT } from "../api";
import { useComputerApi, useComputerScope } from "../computer-scope";
import type { Json } from "../types";
import { formatDate, t, tLabel } from "../lib/i18n";
import { withNodes } from "../lib/text-nodes";

const KIND_LABEL: Record<string, { title: string; note: string }> = {
  patch: { title: t("패치"), note: t("쓰던 버전대를 유지하고 문제만 고칩니다.") },
  minor: { title: t("마이너"), note: t("새 기능과 바뀐 동작이 함께 들어옵니다.") },
  major: { title: t("메이저"), note: t("크게 바뀌므로 변경 내역을 먼저 확인하세요.") },
};
const PREVIEW_LABEL = { title: t("프리뷰"), note: t("정식으로 나오기 전의 시험용입니다. 덜 확인된 기능이나 오류가 있을 수 있습니다.") };
// 정식으로 나오기 전의 버전인지.
const isPreview = (version: string): boolean => version.includes("-");
// 공개하지 않고 그 컴퓨터에서 만든 버전인지(#357).
const isLocalBuild = (version: string): boolean => version.includes(".local.");
// 이 컴퓨터에서 만든 앱을 쓰는 방식.
const LOCAL_MODES = [["off", t("끔")], ["manual", t("버튼을 눌러 바꾸기")], ["auto", t("새로 만들면 저절로 바꾸기")]] as const;
// 정식 버전에서 프리뷰로 넘어가기 전에 알려야 할 내용(#319).
export const PREVIEW_WARNING = t("정식 버전이 아닌 시험용 프리뷰입니다. 설치하면 다음 프리뷰도 새 버전으로 알려 주고, 같은 번호의 정식 버전이 나오면 정식으로 올라갑니다. 지금 버전으로 되돌리려면 설치 파일을 직접 받아 다시 설치해야 합니다.");
const STEP_LABEL: Record<string, string> = { download: t("내려받는 중…"), install: t("설치하는 중… 몇 분 걸릴 수 있습니다."), wait: t("설치 준비를 마쳤습니다. 진행 중인 작업이 끝나면 다시 시작합니다."), restart: t("다시 시작하는 중…") };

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
  const guide = status.installKind === "docker" ? withNodes(t("서버에서 저장소를 새 버전으로 받은 뒤 {command}를 실행하세요."), { command: <code>docker compose up -d --build</code> })
    : status.installKind === "desktop" ? t("아래 링크에서 새 설치 파일을 받아 설치하세요. 설정과 채팅은 유지됩니다.")
    : status.installKind === "source" ? withNodes(t("서버에서 새 버전의 소스를 받은 뒤 {install}와 {build}를 실행하고 다시 시작하세요."), { install: <code>npm ci</code>, build: <code>npm run build</code> })
    : t("아래 링크에서 새 압축 파일을 받아 설치 폴더에 덮어 풀고 설치 스크립트를 다시 실행하세요. 다음부터는 여기서 바로 설치할 수 있습니다.");
  return <p className="app-update-guide">{guide}</p>;
}

// 패치·마이너·메이저 가운데 설치할 버전을 고른다. 프리뷰는 설정 화면에서만 따로 보여준다.
function UpdateChoices({ status, admin, withPreview = false, onStatus }: { status: Json; admin: boolean; withPreview?: boolean; onStatus(value: Json): void }): React.ReactElement | null {
  const api = useComputerApi();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const preview = withPreview && status.preview ? String(status.preview.version) : "";
  // 이 컴퓨터에서 만든 앱. 이 기능이 없는 옛 버전의 컴퓨터는 값을 보내지 않는다.
  const local: Json | null = withPreview && status.localBuilds?.version ? status.localBuilds : null;
  if (!status.choices?.length && !preview && !local) return null;
  // 고른 버전의 설치를 시작한다. 이후 진행 상태는 주기 조회로 받는다.
  async function install(version: string): Promise<void> {
    if (version === preview && !window.confirm(`${t("v{version}을(를) 받을까요?", { version })}\n\n${PREVIEW_WARNING}`)) return;
    if (status.busy && status.restartStopsChats && !window.confirm(t("작업 중인 채팅이 있습니다. 지금 설치하면 그 작업이 중단됩니다. 설치할까요?"))) return;
    setBusy(true); setError("");
    try { onStatus(await api("/admin/updates/install", { method: "POST", body: JSON.stringify({ version }) })); }
    catch (caught: any) { setError(caught?.message || t("업데이트를 시작하지 못했습니다.")); }
    finally { setBusy(false); }
  }
  return <>
    <ul className="app-update-choices">{local && <li key={local.version}>
      <div><strong>v{local.version}</strong> <span className="app-update-kind preview">{t("직접 만든 앱")}</span>
        <small>{t("이 컴퓨터에서 {time}에 만들었습니다. 공개한 버전이 아닙니다.", { time: formatDate(new Date(local.builtAt), { dateStyle: "medium", timeStyle: "short" }) })}</small></div>
      {admin && status.canInstall && <button type="button" className="primary" disabled={busy || Boolean(status.progress)} onClick={() => void install(local.version)}><Download size={15} aria-hidden="true" /> {t("설치")}</button>}
    </li>}
    {status.choices.map((choice: Json) => { const label = isPreview(choice.version) ? PREVIEW_LABEL : KIND_LABEL[choice.kind]; return <li key={choice.version}>
      <div><strong>v{choice.version}</strong> <span className={`app-update-kind${label === PREVIEW_LABEL ? " preview" : ""}`}>{label?.title}</span><small>{label?.note}</small>
        <a href={`${status.releasesUrl}/tag/v${choice.version}`} target="_blank" rel="noreferrer">{t("변경 내역")}</a></div>
      {admin && status.canInstall && <button type="button" className="primary" disabled={busy || Boolean(status.progress)} onClick={() => void install(choice.version)}><Download size={15} aria-hidden="true" /> {t("설치")}</button>}
    </li>; })}
    {preview && <li className="app-update-preview">
      <div><strong>v{preview}</strong> <span className="app-update-kind preview">{PREVIEW_LABEL.title}</span><small>{PREVIEW_LABEL.note} {t("자동으로 설치하지 않습니다.")}</small>
        <a href={`${status.releasesUrl}/tag/v${preview}`} target="_blank" rel="noreferrer">{t("변경 내역")}</a></div>
      {admin && status.canInstall && <button type="button" disabled={busy || Boolean(status.progress)} onClick={() => void install(preview)}><Download size={15} aria-hidden="true" /> {t("프리뷰 받기")}</button>}
    </li>}</ul>
    {admin && status.canInstall && <p className="muted">{status.installKind === "desktop" ? t("설치하면 앱이 꺼졌다가 새 버전으로 다시 열립니다.") : t("설치하면 서버가 다시 시작됩니다.")} {status.restartStopsChats ? t("실행 중인 채팅도 꺼지며, 다시 열어 이어갈 수 있습니다.") : t("실행 중인 채팅은 유지됩니다.")}</p>}
    {admin && !status.canInstall && <><ManualGuide status={status} /><a href={status.releasesUrl} target="_blank" rel="noreferrer">{t("설치 파일 받기")}</a></>}
    {status.progress && <p className="app-update-progress" role="status">v{status.progress.version} {STEP_LABEL[status.progress.step]}</p>}
    {(error || status.installError) && <p className="error-text" role="alert">{error || tLabel(status.installError)}</p>}
    {!status.progress && status.lastResult && !status.lastResult.ok && <p className="error-text">{t("지난 업데이트(v{version}) 실패: {error}", { version: status.lastResult.to, error: tLabel(status.lastResult.error || "") })}</p>}
  </>;
}

// 필수 업데이트가 있으면 다른 화면 대신 보여준다. 닫을 수 없다.
export function RequiredUpdateScreen({ status, admin, onStatus, onLogout }: { status: Json; admin: boolean; onStatus(value: Json): void; onLogout(): void }): React.ReactElement {
  const patch = status.choices.some((choice: Json) => choice.kind === "patch");
  return <main className="app-update-required"><section className="card" aria-labelledby="app-update-title">
    <h1 id="app-update-title"><ShieldAlert size={22} aria-hidden="true" /> {t("필수 업데이트가 있습니다")}</h1>
    <p>{t("지금 버전 v{version}에 치명적인 문제가 있어, 업데이트해야 계속 사용할 수 있습니다. 이미 실행 중인 작업은 계속 진행됩니다.", { version: status.current })}</p>
    <ul className="app-update-reasons">{status.advisories.map((item: Json) => <li key={item.id}>{item.title}</li>)}</ul>
    <p>{patch
      ? status.choices.length > 1 ? t("쓰던 버전대의 패치만 설치해도 되고, 새 버전으로 올려도 됩니다.") : t("쓰던 버전대의 패치로 해결됩니다.")
      : t("쓰던 버전대에는 고친 패치가 없어 아래 버전으로 올려야 합니다.")}</p>
    {!admin && <p>{t("관리자에게 업데이트를 요청하세요.")}</p>}
    <UpdateChoices status={status} admin={admin} onStatus={onStatus} />
    <div className="app-update-footer"><button type="button" onClick={onLogout}>{t("로그아웃")}</button></div>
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
    catch (error: any) { setMessage(error?.message || t("확인하지 못했습니다.")); }
    finally { setChecking(false); }
  }
  async function toggle(autoPatch: boolean): Promise<void> {
    setMessage("");
    try { setStatus(await api("/admin/updates/settings", { method: "PUT", body: JSON.stringify({ autoPatch }) })); setMessage(t("저장했습니다.")); }
    catch (error: any) { setMessage(error?.message || t("저장하지 못했습니다.")); }
  }
  // 이 컴퓨터에서 만든 앱을 쓰는 방식을 바꾼다. 자동 패치 설정은 보내지 않아 그대로 남는다(#357).
  async function changeLocal(localBuilds: string): Promise<void> {
    setMessage("");
    try { setStatus(await api("/admin/updates/settings", { method: "PUT", body: JSON.stringify({ localBuilds }) })); setMessage(t("저장했습니다.")); }
    catch (error: any) { setMessage(error?.message || t("저장하지 못했습니다.")); }
  }
  if (!status) return <article className="card"><div className="card-top">{t("앱 업데이트")}</div><p className="muted">{t("불러오는 중…")}</p></article>;
  return <article className="card app-update-card"><div className="card-top">{t("앱 업데이트")}</div>
    <p>{t("현재 버전")} <strong>v{status.current}</strong>{isPreview(status.current) && <> <span className="app-update-kind preview">{isLocalBuild(status.current) ? t("직접 만든 앱") : PREVIEW_LABEL.title}</span></>}</p>
    {!status.enabled ? <p className="muted">{t("서버 설정에서 업데이트 확인을 꺼 두었습니다.")}</p> : <>
      {!status.choices.length && !status.localBuilds?.version && <p className="muted">{!status.checkedAt ? t("아직 확인하지 않았습니다.") : isLocalBuild(status.current) ? t("새로 공개된 버전이 없습니다.") : isPreview(status.current) ? t("최신 프리뷰를 쓰고 있습니다.") : t("최신 정식 버전을 쓰고 있습니다.")}</p>}
      <UpdateChoices status={status} admin withPreview onStatus={setStatus} />
      <label className="idle-toggle"><input type="checkbox" checked={status.autoPatch} disabled={!status.canInstall && !status.autoPatch} onChange={(event) => void toggle(event.target.checked)} />{t("패치 버전 자동 업데이트")}</label>
      <p className="muted idle-note">{status.canInstall
        ? isPreview(status.current) ? t("프리뷰를 쓰는 동안에는 같은 버전대의 새 프리뷰도, 작업 중인 채팅이 없을 때 자동으로 설치합니다.")
          : t("같은 버전대의 정식 패치만, 작업 중인 채팅이 없을 때 설치하고 다시 시작합니다. 마이너·메이저와 프리뷰는 직접 고릅니다.")
        : t("이 설치 방식은 자동으로 설치할 수 없어 새 버전만 알려 줍니다.")}</p>
      {status.localBuilds && <>
        <label className="app-update-local">{t("이 컴퓨터에서 만든 앱")}
          <select value={status.localBuilds.mode} onChange={(event) => void changeLocal(event.target.value)}>{LOCAL_MODES.map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}</select></label>
        <p className="muted idle-note">{status.localBuilds.mode === "off" ? t("켜면 빌드 스크립트로 이 컴퓨터에서 만든 앱을 공개하지 않고도 업데이트로 받습니다.")
          : status.localBuilds.mode === "manual" ? t("새로 만든 앱이 위 목록에 나오면 설치를 눌러 바꿉니다.")
          : t("새로 만든 앱이 있으면 작업 중인 채팅이 없을 때 저절로 바꾸고 다시 시작합니다.")}{status.localBuilds.mode !== "off" && !status.localBuilds.version && !status.localBuilds.error && <> {t("지금은 새로 만든 앱이 없습니다.")}</>}</p>
        {status.localBuilds.error && <p className="error-text">{tLabel(status.localBuilds.error)}</p>}
      </>}
      <div className="slack-settings-actions"><button type="button" disabled={checking} onClick={() => void check()}><RefreshCw size={15} aria-hidden="true" /> {checking ? t("확인 중…") : t("지금 확인")}</button></div>
      {status.checkError && <p className="error-text">{tLabel(status.checkError)}</p>}
    </>}
    {message && <span className="attachment-status" role="status">{message}</span>}
  </article>;
}
