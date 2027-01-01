import React, { useState } from "react";
import type { SecurityCheckItem, SecurityCheckLevel, SecurityCheckResult } from "../../../shared/system-security";
import { api } from "../../api";
import type { ConnectedComputer } from "../federation/FederationSettingsCard";
import { serverLabel, t } from "../../lib/i18n";

const levels = (): Array<{ id: SecurityCheckLevel; label: string }> => [{ id: "danger", label: t("위험") }, { id: "warn", label: t("주의") }, { id: "info", label: t("참고") }, { id: "unknown", label: t("확인 못 함") }, { id: "ok", label: t("괜찮음") }];
const groups = () => [{ id: "network", label: t("내부 네트워크") }, { id: "computer", label: t("컴퓨터 설정") }];

interface Report { id: string; name: string; result?: SecurityCheckResult; error?: string }

// 점검 항목 하나. 자세한 내용과 고치는 방법은 눌러야 보인다.
function CheckItem({ item }: { item: SecurityCheckItem }): React.ReactElement {
  const level = levels().find(({ id }) => id === item.level)!; const head = <><span className={`security-check-level ${item.level}`}>{level.label}</span><span>{serverLabel(item.title, item.titleText)}</span></>;
  if (!item.detail && !item.fix) return <li><div className="security-check-row">{head}</div></li>;
  return <li><details><summary className="security-check-row">{head}</summary>{item.detail && <p className="security-check-detail">{serverLabel(item.detail, item.detailText)}</p>}{item.fix && <p className="security-check-fix">{serverLabel(item.fix, item.fixText)}</p>}</details></li>;
}

// 이 WAM과 연결된 컴퓨터의 서버 설정, 내부망 노출을 한 번에 점검하는 관리자 카드(#269).
export function SecurityCheckCard({ nodes }: { nodes: ConnectedComputer[] }): React.ReactElement {
  const [reports, setReports] = useState<Report[]>([]);
  const [checking, setChecking] = useState(false);

  async function check(): Promise<void> {
    setChecking(true);
    const targets: Report[] = [{ id: "local", name: t("이 WAM") }, ...nodes.map(({ id, name }) => ({ id, name }))]; setReports(targets);
    await Promise.all(targets.map(async ({ id, name }) => {
      const report: Report = { id, name };
      try {
        const result = await api(`${id === "local" ? "" : `/federation/nodes/${encodeURIComponent(id)}/api`}/system/security-check`) as SecurityCheckResult;
        if (!Array.isArray(result?.items)) throw new Error(t("이 컴퓨터의 WAM은 보안 점검을 지원하지 않는 이전 버전입니다."));
        report.result = result;
      } catch (error: any) { report.error = error?.status === 404 ? t("이 컴퓨터의 WAM은 보안 점검을 지원하지 않는 이전 버전입니다.") : error?.message || t("점검하지 못했습니다."); }
      setReports((current) => current.map((item) => item.id === id ? report : item));
    }));
    setChecking(false);
  }

  return <article className="card security-check-card"><div className="card-top">{t("보안 점검")}</div>
    <p>{t("컴퓨터마다 자기 설정을 읽기만 하고 바꾸지 않습니다. 네트워크의 다른 기기에는 접속하지 않습니다.")}</p>
    <div className="slack-settings-actions"><button type="button" className="primary" disabled={checking} onClick={() => void check()}>{checking ? t("점검하는 중…") : reports.length ? t("다시 점검") : t("점검하기")}</button></div>
    {reports.map(({ id, name, result, error }) => <section key={id} className="security-check-report" aria-label={t("{computer} 점검 결과", { computer: name })} aria-busy={!result && !error}>
      <h3>{name}</h3>
      {error ? <p className="server-log-status" role="alert">{error}</p> : !result ? <p className="security-check-summary">{t("점검하는 중…")}</p> : <>
        <p className="security-check-summary">{levels().flatMap(({ id: level, label }) => { const count = result.items.filter((item) => item.level === level).length; return count ? [`${label} ${count}`] : []; }).join(" · ")}</p>
        {groups().filter((group) => result.items.some((item) => item.group === group.id)).map((group) => <React.Fragment key={group.id}><h4>{group.label}</h4><ul>{levels().flatMap(({ id: level }) => result.items.filter((item) => item.group === group.id && item.level === level)).map((item) => <CheckItem key={item.id} item={item} />)}</ul></React.Fragment>)}
      </>}
    </section>)}
  </article>;
}
