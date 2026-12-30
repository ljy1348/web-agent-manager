import React, { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, Download, X } from "lucide-react";
import { api, apiOn, getActiveFederationNode } from "../../api";
import { copyText } from "../../lib/clipboard";
import { useDialogHistory } from "../../lib/dialog-history";
import { locale, t } from "../../lib/i18n";

interface Link { id: string; created_at: string; last_used_at: string | null }
interface Imported { sites: Array<{ site: string; at: string }>; bookmarks: Array<{ title: string; url: string }> }

// 확장 프로그램이 읽을 연결 코드. 지금 접속한 메인 주소로 보내게 한다.
function linkCode(token: string): string {
  return `wamb1.${btoa(JSON.stringify({ u: window.location.origin, t: token })).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}`;
}

// DB의 시각은 UTC인데 표시가 없다.
function when(value: string): string { return new Date(/Z$/.test(value) ? value : `${value.replace(" ", "T")}Z`).toLocaleString(locale); }

// 쓰던 브라우저의 로그인과 북마크를 확장 프로그램으로 받는 설정(#290). 연결은 메인이, 받은 로그인은 프로젝트가 있는 컴퓨터가 갖는다.
export function BrowserImportDialog({ projectId, projectName, onClose }: { projectId: number; projectName: string; onClose: () => void }): React.ReactElement {
  const [nodeId] = useState(getActiveFederationNode);
  const [links, setLinks] = useState<Link[]>([]);
  const [imported, setImported] = useState<Imported>({ sites: [], bookmarks: [] });
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dismiss = useDialogHistory(true, onClose, "browser-import");
  const load = useCallback(async (): Promise<void> => {
    const [linked, received] = await Promise.all([apiOn(null, `/browser-links?projectId=${projectId}${nodeId ? `&nodeId=${encodeURIComponent(nodeId)}` : ""}`), api(`/projects/${projectId}/browser-import`)]);
    setLinks(linked.links); setImported(received);
  }, [nodeId, projectId]);
  const run = async (work: () => Promise<unknown>): Promise<void> => {
    setBusy(true); setError("");
    try { await work(); await load(); } catch (caught) { setError(caught instanceof Error ? caught.message : t("요청을 처리하지 못했습니다.")); } finally { setBusy(false); }
  };
  useEffect(() => { void run(async () => undefined); }, [load]);
  const create = (): Promise<void> => run(async () => {
    const { token } = await apiOn(null, "/browser-links", { method: "POST", body: JSON.stringify({ nodeId, projectId, projectName }) });
    setCode(linkCode(token)); setCopied(false);
  });
  const clear = (): void => {
    if (window.confirm(t("가져온 로그인과 북마크를 이 프로젝트의 브라우저에서 지울까요?"))) void run(() => api(`/projects/${projectId}/browser-import`, { method: "POST", body: JSON.stringify({ kind: "clear" }) }));
  };
  return createPortal(<div className="modal-backdrop" role="presentation">
    <section className="repository-project-dialog browser-import" role="dialog" aria-modal="true" aria-labelledby="browser-import-title">
      <header><h2 id="browser-import-title">{t("쓰던 브라우저에서 가져오기")}</h2><button type="button" className="icon-button" aria-label={t("닫기")} onClick={() => dismiss()}><X size={18} aria-hidden="true" /></button></header>
      <div className="project-form">
        <p className="project-form-note">{t("쓰던 Chrome이나 Edge에서 고른 사이트의 로그인을 이 프로젝트의 브라우저로 보냅니다. 저장된 비밀번호는 보내지 않습니다.")}</p>
        <ol>
          <li><p>{t("컴퓨터에서 확장 프로그램을 내려받아 압축을 풉니다.")}</p><a className="button" href="/api/browser-links/extension.zip" download><Download size={16} aria-hidden="true" />{t("확장 프로그램 내려받기")}</a></li>
          <li><p>{t("chrome://extensions를 열고 개발자 모드를 켠 뒤, 압축해제된 확장 프로그램을 로드합니다에서 푼 폴더를 고릅니다.")}</p></li>
          <li><p>{t("연결 코드를 만들어 확장 프로그램에 붙여 넣습니다.")}</p>
            {code ? <div className="browser-import-code"><input readOnly aria-label={t("연결 코드")} value={code} onFocus={(event) => event.target.select()} /><button type="button" onClick={() => { copyText(code); setCopied(true); }}>{copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}{copied ? t("복사함") : t("복사")}</button></div>
              : <button type="button" className="primary" disabled={busy} onClick={() => void create()}>{t("연결 코드 만들기")}</button>}
            {code && <small>{t("이 코드는 다시 볼 수 없습니다. 다른 사람에게 보내지 마세요.")}</small>}</li>
          <li><p>{t("보낼 사이트를 연 탭에서 확장 프로그램을 누릅니다. 로그인이 바뀌면 자동으로 맞춥니다.")}</p></li>
        </ol>
        {links.length > 0 && <div><h3>{t("연결한 브라우저")}</h3><ul>{links.map((link) => <li key={link.id}><span>{t("{time}에 연결", { time: when(link.created_at) })}<small>{link.last_used_at ? t("마지막으로 받음: {time}", { time: when(link.last_used_at) }) : t("아직 받은 것이 없습니다.")}</small></span><button type="button" disabled={busy} onClick={() => void run(() => apiOn(null, `/browser-links/${link.id}/remove`, { method: "POST" }))}>{t("연결 끊기")}</button></li>)}</ul></div>}
        {(imported.sites.length > 0 || imported.bookmarks.length > 0) && <div><h3>{t("가져온 로그인")}</h3><ul>{imported.sites.map(({ site, at }) => <li key={site}><span>{site}<small>{when(at)}</small></span></li>)}{imported.bookmarks.length > 0 && <li><span>{t("북마크 {count}개", { count: imported.bookmarks.length })}</span></li>}</ul><button type="button" className="danger" disabled={busy} onClick={clear}>{t("가져온 것 모두 지우기")}</button></div>}
        <p className="project-form-note">{t("은행과 결제 사이트는 기본으로 보내지 않습니다. 로그인이 기기에 묶인 사이트는 옮겨도 다시 로그인해야 할 수 있습니다.")}</p>
        {error && <div className="error" role="alert">{error}</div>}
      </div>
    </section>
  </div>, document.body);
}
