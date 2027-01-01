import React, { useEffect, useState } from "react";
import { api } from "../../api";
import type { ConnectedComputer } from "../federation/FederationSettingsCard";
import "./provider-settings-card.css";
import { formatNumber, serverLabel, serverLabels, t } from "../../lib/i18n";

interface ProjectItem { id: number; name: string; path: string }
interface EnvironmentStep { kind: "node" | "python"; dir: string; venvName?: string; pythonVersion?: string }
interface Preview { fileCount: number; bytes: number; steps: EnvironmentStep[]; warnings: string[]; warningTexts?: unknown[]; busyChats: number[] }
interface JobStep { label: string; labelText?: unknown; command: string; status: "pending" | "running" | "succeeded" | "failed" | "skipped"; output: string }
interface Job { id: string; projectPath: string; status: "running" | "succeeded" | "failed"; steps: JobStep[] }
interface Transfer { id: string; nodeId: string; state: "uploading" | "extracting" | "done" | "failed"; destination: string; sentBytes: number; sourceBytes: number; error?: string; remoteJob?: Job }

const stepLabel = (status: JobStep["status"]): string => ({ pending: t("대기"), running: t("진행 중"), succeeded: t("완료"), failed: t("실패"), skipped: t("건너뜀") })[status];

function formatBytes(bytes: number): string {
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)}KB` : bytes < 1024 ** 3 ? `${(bytes / 1024 / 1024).toFixed(1)}MB` : `${(bytes / 1024 ** 3).toFixed(2)}GB`;
}

function describeStep(step: EnvironmentStep): string {
  const where = step.dir || t("루트");
  return step.kind === "node" ? t("Node 의존성 ({path})", { path: `${where}/node_modules` }) : t("Python 가상환경 ({path})", { path: `${where}/${step.venvName}${step.pythonVersion ? `, ${step.pythonVersion}` : ""}` });
}

// 프로젝트 전체를 연결 컴퓨터로 복사하고, 대상에서 다시 만드는 실행 환경의 진행 상황을 보여주는 카드(#137).
export function ProjectTransferCard({ nodes }: { nodes: ConnectedComputer[] }): React.ReactElement {
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [projectId, setProjectId] = useState("");
  const [nodeId, setNodeId] = useState(nodes[0]?.id ?? "");
  const [name, setName] = useState("");
  const [destinationPath, setDestinationPath] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [install, setInstall] = useState(false);
  const [transfer, setTransfer] = useState<Transfer | null>(null);
  const [job, setJob] = useState<{ nodeId: string; job: Job } | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

  useEffect(() => { if (!nodes.some((node) => node.id === nodeId)) setNodeId(nodes[0]?.id ?? ""); }, [nodes, nodeId]);
  useEffect(() => { void api("/projects").then((data) => setProjects(Array.isArray(data?.projects) ? data.projects : [])).catch(() => undefined); }, []);
  useEffect(() => {
    setPreview(null);
    if (!projectId) return;
    setName(projects.find((item) => String(item.id) === projectId)?.name ?? "");
    void api(`/projects/${projectId}/transfer-preview`).then(setPreview).catch((error: any) => setStatus(error?.message || t("프로젝트를 확인하지 못했습니다.")));
  }, [projectId, projects]);
  // 이 WAM이 조각을 보내고 대상이 압축을 풀 때까지 1초마다 송신 상태를 읽는다.
  useEffect(() => {
    if (!transfer || !["uploading", "extracting"].includes(transfer.state)) return;
    const timer = window.setTimeout(() => {
      void api(`/project-transfers/${transfer.id}`).then((data) => {
        const next: Transfer | undefined = data?.transfer;
        if (!next) return;
        setTransfer(next);
        if (next.state === "done" && next.remoteJob) {
          setJob({ nodeId: next.nodeId, job: next.remoteJob });
          setStatus(t("{computer}의 {path}에 복사하고 프로젝트로 등록했습니다.", { computer: nodes.find((node) => node.id === next.nodeId)?.name ?? t("대상"), path: next.remoteJob.projectPath }));
        }
        if (next.state === "failed") setStatus(next.error || t("프로젝트를 보내지 못했습니다."));
      }).catch(() => setTransfer({ ...transfer }));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [transfer, nodes]);
  // 대상 컴퓨터의 환경 재구성 작업이 끝날 때까지 2초마다 상태를 읽는다.
  useEffect(() => {
    if (!job || job.job.status !== "running") return;
    const timer = window.setTimeout(() => {
      void api(`/federation/nodes/${encodeURIComponent(job.nodeId)}/api/project-transfer/jobs/${job.job.id}`)
        .then((data) => data?.job && setJob({ nodeId: job.nodeId, job: data.job }))
        .catch(() => setJob({ ...job }));
    }, 2000);
    return () => window.clearTimeout(timer);
  }, [job]);

  async function send(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    const node = nodes.find((item) => item.id === nodeId);
    const project = projects.find((item) => String(item.id) === projectId);
    if (!node || !project || !preview) return;
    const values = { project: project.name, computer: node.name, files: formatNumber(preview.fileCount), size: formatBytes(preview.bytes), count: preview.steps.length };
    if (!window.confirm(preview.steps.length && install
      ? t("{project}을(를) {computer}에 복사할까요?\n파일 {files}개({size})를 보내고, 대상에서 실행 환경 {count}개를 다시 설치합니다. 프로젝트와 패키지의 설치 스크립트가 그 컴퓨터에서 실행됩니다. 이 컴퓨터의 원본은 그대로 남습니다.", values)
      : t("{project}을(를) {computer}에 복사할까요?\n파일 {files}개({size})를 보내고, 의존성은 설치하지 않습니다. 이 컴퓨터의 원본은 그대로 남습니다.", values))) return;
    setBusy(true); setStatus(""); setJob(null); setTransfer(null);
    try {
      const data = await api(`/projects/${projectId}/transfer`, { method: "POST", body: JSON.stringify({ nodeId, name, destinationPath: destinationPath.trim() || undefined, install }) });
      setTransfer(data.transfer);
    } catch (error: any) { setStatus(error?.message || t("프로젝트를 보내지 못했습니다.")); }
    finally { setBusy(false); }
  }

  const sending = transfer?.state === "uploading" || transfer?.state === "extracting";
  const blocked = !preview || preview.busyChats.length > 0 || !nodeId || sending;
  return <article className="card provider-settings-card project-transfer-card">
    <div className="card-top"><span>{t("프로젝트 이동")}</span></div>
    <p className="muted">{t("프로젝트 폴더 전체(.git, .env 같은 Git 밖 파일, 커밋하지 않은 변경 포함)를 연결 컴퓨터에 복사해 등록합니다. 복사만으로는 깨지는 node_modules·Python 가상환경은 빼고 보내며, 원하면 대상에서 lockfile 기준으로 다시 설치합니다. 채팅 기록과 채팅 전용 worktree의 미커밋 변경은 옮기지 않습니다.")}</p>
    <form className="slack-settings-form" onSubmit={(event) => void send(event)}>
      <div className="server-log-filters">
        <label>{t("프로젝트")}<select value={projectId} onChange={(event) => setProjectId(event.target.value)} required>
          <option value="">{t("선택하세요")}</option>
          {projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <label>{t("보낼 컴퓨터")}<select value={nodeId} onChange={(event) => setNodeId(event.target.value)} required>
          {nodes.map((node) => <option key={node.id} value={node.id}>{node.name}</option>)}
        </select></label>
      </div>
      <label>{t("대상에서 쓸 이름")}<input value={name} onChange={(event) => setName(event.target.value)} maxLength={120} placeholder={t("프로젝트 이름")} /></label>
      <label>{t("대상 경로(선택)")}<input value={destinationPath} onChange={(event) => setDestinationPath(event.target.value)} placeholder={t("비우면 대상 컴퓨터의 프로젝트 폴더/이름")} /></label>
      {preview && <div className="provider-settings-summary-item project-transfer-preview">
        <strong>{t("파일 {count}개", { count: formatNumber(preview.fileCount) })} · {formatBytes(preview.bytes)}</strong>
        {preview.steps.length ? preview.steps.map((step) => <small key={`${step.kind}:${step.dir}:${step.venvName ?? ""}`}>{t("보내지 않는 환경: {name}", { name: describeStep(step) })}</small>) : <small>{t("다시 설치할 실행 환경 없음")}</small>}
        {serverLabels(preview.warnings, preview.warningTexts).map((warning) => <small key={warning} className="project-transfer-warning">⚠ {warning}</small>)}
        {preview.busyChats.length > 0 && <small className="project-transfer-warning">{t("작업 중인 채팅({chats})이 끝난 뒤에 옮길 수 있습니다.", { chats: preview.busyChats.map((id) => `#${id}`).join(", ") })}</small>}
      </div>}
      {preview && preview.steps.length > 0 && <label className="idle-toggle"><input type="checkbox" checked={install} onChange={(event) => setInstall(event.target.checked)} />{t("대상에서 의존성도 설치 (프로젝트와 패키지의 설치 스크립트가 실행되므로 믿는 프로젝트만)")}</label>}
      <div className="slack-settings-actions"><button className="primary" disabled={busy || blocked}>{busy ? t("보내는 중…") : t("복사해서 보내기")}</button></div>
    </form>
    {sending && transfer && <div className="provider-settings-backups" role="status">
      <strong>{transfer.state === "uploading" ? t("보내는 중 · {sent} 보냄 (압축 전 원본 {source})", { sent: formatBytes(transfer.sentBytes), source: formatBytes(transfer.sourceBytes) }) : t("대상 컴퓨터에서 압축을 푸는 중…")}</strong>
      <small className="muted">{t("대상 경로: {path}", { path: transfer.destination })}</small>
    </div>}
    {job && <div className="provider-settings-backups">
      <strong>{nodes.find((node) => node.id === job.nodeId)?.name}: {job.job.status === "running" ? t("실행 환경 재구성 진행 중") : job.job.status === "succeeded" ? t("실행 환경 재구성 완료") : t("실행 환경 재구성 일부 실패")}</strong>
      {job.job.steps.length === 0 && <p className="muted">{t("다시 설치할 환경이 없습니다.")}</p>}
      {job.job.steps.map((step, index) => <details key={index} className={`project-transfer-step status-${step.status}`} open={step.status === "failed"}>
        <summary><span>{serverLabel(step.label, step.labelText)}</span><i>{stepLabel(step.status)}</i></summary>
        <code>{step.command}</code>
        {step.output && <pre>{serverLabel(step.output)}</pre>}
      </details>)}
    </div>}
    {status && <p className="attachment-status provider-settings-status" aria-live="polite">{status}</p>}
  </article>;
}
