import React, { useEffect, useState } from "react";
import { api } from "../../api";
import { copyAndReport } from "../../lib/clipboard";
import type { ConnectedComputer } from "../federation/FederationSettingsCard";
import { t } from "../../lib/i18n";

// 최근 오류를 모아 개인정보를 가린 신고 내용을 보여주고, 확인한 내용으로 GitHub 신고 화면을 연다(#181). 스스로 보내지 않는다.
export function ProblemReportCard({ nodes }: { nodes: ConnectedComputer[] }): React.ReactElement {
  const [target, setTarget] = useState("");
  const [report, setReport] = useState("");
  const [issueUrl, setIssueUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

  // 고친 내용으로 신고 화면 주소를 다시 만든다. 링크를 바로 누를 수 있게 입력이 멈추면 미리 준비한다.
  useEffect(() => {
    setIssueUrl("");
    if (!report.trim()) return;
    let stale = false;
    const timer = window.setTimeout(() => {
      api("/admin/problem-report/issue-url", { method: "POST", body: JSON.stringify({ report }) }).then((data) => { if (!stale) setIssueUrl(data.url); }).catch((error: any) => { if (!stale) setStatus(error?.message || t("신고 화면 주소를 만들지 못했습니다.")); });
    }, 400);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [report]);

  async function create(): Promise<void> {
    setBusy(true); setStatus("");
    try {
      const data = await api(`${target ? `/federation/nodes/${encodeURIComponent(target)}/api` : ""}/admin/problem-report`);
      setReport(data.report);
    } catch (error: any) {
      setStatus(target ? t("신고 내용을 받지 못했습니다. 컴퓨터가 꺼져 있거나 WAM이 이전 버전일 수 있습니다. ({reason})", { reason: error?.message || t("알 수 없는 오류") }) : error?.message || t("신고 내용을 만들지 못했습니다."));
    } finally { setBusy(false); }
  }

  return <article className="card problem-report-card"><div className="card-top">{t("문제 신고")}</div>
    <p className="muted">{t("최근 오류를 모아 신고 내용을 만듭니다. 토큰, 이메일, 주소, 폴더, 사용자·프로젝트·채팅 이름은 가립니다. 확인하기 전에는 아무것도 보내지 않습니다.")}</p>
    <div className="problem-report-actions">
      {nodes.length > 0 && <label>{t("컴퓨터")}<select value={target} onChange={(event) => { setTarget(event.target.value); setReport(""); }}><option value="">{t("이 WAM")}</option>{nodes.map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}</select></label>}
      <button type="button" className={report ? "" : "primary"} disabled={busy} onClick={() => void create()}>{busy ? t("모으는 중…") : report ? t("다시 만들기") : t("신고 내용 만들기")}</button>
    </div>
    {report && <>
      <textarea aria-label={t("신고 내용")} value={report} onChange={(event) => setReport(event.target.value)} spellCheck={false} />
      <p className="muted"><strong>{t("GitHub에 올리면 누구나 볼 수 있습니다.")}</strong> {t("남은 개인정보가 없는지 확인하고, 어떤 문제였는지 적어 주세요.")}</p>
      <div className="problem-report-actions">
        <a className={`primary${issueUrl ? "" : " disabled"}`} href={issueUrl || undefined} aria-disabled={!issueUrl} target="_blank" rel="noreferrer">{t("GitHub 신고 화면 열기")}</a>
        <button type="button" onClick={() => void copyAndReport(report, t("복사했습니다."), setStatus)}>{t("내용 복사")}</button>
      </div>
    </>}
    {status && <span className="attachment-status" role="status">{status}</span>}
  </article>;
}
