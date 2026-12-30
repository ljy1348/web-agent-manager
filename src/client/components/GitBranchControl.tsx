import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, GitBranch, FolderInput, Plus, X } from "lucide-react";
import { api } from "../api";
import { isNotRepository } from "../lib/git-repository";
import type { Json } from "../types";
import "./git-branch-control.css";
import { t } from "../lib/i18n";

interface GitBranchControlProps {
  projectId: number;
  chat: Json | null;
  canManage: boolean;
  variant?: "bar" | "inline";
  onChanged?: () => void | Promise<void>;
}

// 폴링마다 이전 값을 지우면 위젯이 사라졌다 나타나므로, 성공 응답으로만 교체한다.
export function shouldClearWorkspaceBeforeLoad(): boolean {
  return false;
}

// 선택 채팅의 브랜치·worktree 상태 조회와 전환 UI를 제공한다.
export function GitBranchControl({ projectId, chat, canManage, variant = "bar", onChanged }: GitBranchControlProps): React.ReactElement | null {
  const [workspace, setWorkspace] = useState<Json | null>(null);
  const [branch, setBranch] = useState("");
  const [mode, setMode] = useState<"shared" | "worktree">("shared");
  const [newBranch, setNewBranch] = useState("");
  const [externalPath, setExternalPath] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Git 저장소가 아니면 주기적으로 묻지 않고, 답변이 끝날 때만 다시 확인한다(#160).
  const missing = useRef(false);
  // 보던 채팅이나 프로젝트를 옮긴 뒤에 온 이전 답은 버린다.
  const shown = useRef("");

  const query = chat?.id ? `?chatId=${chat.id}` : "";
  const otherWorktrees = useMemo(() => (workspace?.worktrees || []).filter((item: Json) => item.path !== workspace?.path), [workspace]);

  // 서버에서 실제 checkout 상태를 다시 읽는다. 시작마다 비우지 않아 20초 폴링 때 위젯이 깜빡이지 않는다.
  async function load(): Promise<void> {
    const asked = `/projects/${projectId}/git/workspace${query}`;
    try {
      const data = await api(asked);
      if (shown.current !== asked) return;
      missing.current = isNotRepository(data);
      if (missing.current) { setWorkspace(null); setError(""); return; }
      if (!data || typeof data.path !== "string" || !Array.isArray(data.branches)) {
        setError(t("Git 작업공간을 조회하지 못했습니다."));
        return;
      }
      setWorkspace(data);
      setBranch(data.branch || data.branches?.[0]?.name || "");
      setMode(data.mode || "shared");
      setError("");
    } catch (loadError: any) {
      if (shown.current !== asked) return;
      // Git 저장소가 아닌 폴더(프로젝트 없는 대화 등)는 오류가 아니므로 위젯을 숨긴다(#122).
      missing.current = isNotRepository(loadError);
      if (missing.current) { setError(""); return; }
      setError(loadError?.message || t("Git 작업공간을 조회하지 못했습니다."));
    }
  }

  useEffect(() => { shown.current = `/projects/${projectId}/git/workspace${query}`; missing.current = false; setEditing(false); setWorkspace(null); setError(""); void load(); }, [projectId, chat?.id]);
  useEffect(() => { if (missing.current && !chat?.busy) void load(); }, [chat?.busy]);
  // 채팅 터미널 안에서 AI가 직접 git checkout -b 등으로 브랜치를 바꾸면 이 앱의 브랜치 전환 API를
  // 거치지 않아 이 위젯은 그 사실을 알 방법이 없다(실사용 보고: 채팅에서 새 브랜치로 전환해도 GitHub
  // 탭 배지·diff가 예전 브랜치에 계속 머묾). 짧은 주기로 다시 읽어 자연히 따라잡되, 지금 메뉴를
  // 펼쳐 고르는 중이거나 전환 요청이 진행 중이면 화면이 발밑에서 바뀌지 않도록 건너뛴다.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!missing.current && !editing && !busy && document.visibilityState === "visible") void load();
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [projectId, chat?.id, editing, busy]);

  // 기존 또는 새 브랜치를 선택한 공유·전용 작업공간에 적용한다.
  async function switchBranch(target: string, create: boolean): Promise<void> {
    if (!target.trim()) return;
    setBusy(true);
    try {
      const data = await api(`/projects/${projectId}/git/branch`, {
        method: "POST",
        body: JSON.stringify({ chatId: chat?.id || null, branch: target.trim(), create, mode }),
      });
      setWorkspace(data);
      setBranch(data.branch || target.trim());
      setMode(data.mode || mode);
      setNewBranch("");
      setEditing(false);
      setError("");
      await onChanged?.();
    } catch (switchError: any) {
      setError(switchError?.message || t("브랜치를 전환하지 못했습니다."));
    } finally {
      setBusy(false);
    }
  }

  // 대화를 이어 가며 채팅을 다른 worktree로 옮긴다. 일하는 중이면 끝난 뒤에 옮기고, 그 전에는 취소할 수 있다(#267).
  async function moveChat(cancel = false): Promise<void> {
    if (!chat?.id || !cancel && !externalPath) return;
    setBusy(true);
    try {
      const data = await api(`/projects/${projectId}/git/move`, {
        method: "POST",
        body: JSON.stringify(cancel ? { chatId: chat.id, cancel } : { chatId: chat.id, path: externalPath }),
      });
      setWorkspace(data);
      setBranch(data.branch || "");
      setMode(data.mode || "worktree");
      setExternalPath("");
      if (!data.move && !cancel) setEditing(false);
      setError("");
      await onChanged?.();
    } catch (attachError: any) {
      setError(attachError?.message || t("채팅을 옮기지 못했습니다."));
    } finally {
      setBusy(false);
    }
  }

  if (!workspace) {
    if (!error) return null;
    return <section className={`git-branch-control ${variant}`} aria-label={t("Git 브랜치 작업공간")}>
      <span className="git-branch-error" title={error}>{error}</span>
    </section>;
  }
  const branchName = workspace.branch || "detached HEAD";
  // 모바일에서는 접두어(feat/ 등)를 숨겨 좁은 칩에 이름 뒷부분이 보이게 한다(#132).
  const prefixEnd = branchName.lastIndexOf("/") + 1;
  const summary = <>
      <GitBranch size={16} aria-hidden="true" />
      <code>{prefixEnd > 0 && <span className="git-branch-prefix">{branchName.slice(0, prefixEnd)}</span>}{branchName.slice(prefixEnd)}</code>
      <span className="git-workspace-badge">{workspace.mode === "worktree" ? t("전용") : t("공유")}</span>
      {canManage && <ChevronDown className={editing ? "open" : ""} size={14} aria-hidden="true" />}
    </>;
  return <section className={`git-branch-control ${variant}`} aria-label={t("Git 브랜치 작업공간")}>
    {canManage
      ? <button type="button" className="git-branch-trigger" title={`${branchName} · ${workspace.path}`} aria-label={t("Git 작업공간 변경")} aria-expanded={editing} onClick={() => setEditing((value) => !value)}>{summary}</button>
      : <div className="git-branch-trigger readonly" title={`${branchName} · ${workspace.path}`}>{summary}</div>}
    {error && !editing && <span className="git-branch-error" title={error}>{error}</span>}
    {canManage && editing && <div className="git-branch-editor">
      <div className="git-branch-editor-head"><strong>{t("Git 작업공간")}</strong><code>{workspace.path}</code><button type="button" className="icon-button" title={t("작업공간 메뉴 닫기")} aria-label={t("작업공간 메뉴 닫기")} onClick={() => setEditing(false)}><X size={14} /></button></div>
      <div className="git-branch-current">{t("현재 브랜치")} <code>{branchName}</code><span>{workspace.mode === "worktree" ? t("전용 worktree") : t("공유 작업공간")}</span></div>
      <div className="git-branch-switch">
        <select aria-label={t("Git 브랜치 선택")} value={branch} disabled={busy || !workspace.canSwitch} onChange={(event) => setBranch(event.target.value)}>
          {(workspace.branches || []).map((item: Json) => <option key={`${item.remote ? "remote" : "local"}:${item.name}`} value={item.name}>{item.name}{item.remote ? ` ${t("(원격)")}` : ""}</option>)}
        </select>
        <div className="segmented git-workspace-mode" aria-label={t("Git 작업공간 방식")}>
          <button type="button" className={mode === "shared" ? "active" : ""} disabled={busy || !workspace.canSwitch} onClick={() => setMode("shared")}>{t("공유")}</button>
          <button type="button" className={mode === "worktree" ? "active" : ""} disabled={busy || !workspace.canSwitch || !chat} onClick={() => setMode("worktree")}>{t("전용")}</button>
        </div>
        <button type="button" disabled={busy || !workspace.canSwitch || !branch} onClick={() => void switchBranch(branch, false)}>{busy ? t("처리 중") : t("전환")}</button>
      </div>
      <div className="git-branch-create-row">
        <form className="git-new-branch" onSubmit={(event) => { event.preventDefault(); void switchBranch(newBranch, true); }}>
          <input aria-label={t("새 Git 브랜치 이름")} value={newBranch} disabled={busy || !workspace.canSwitch} onChange={(event) => setNewBranch(event.target.value)} placeholder={t("새 브랜치")} />
          <button type="submit" className="icon-button" title={t("새 브랜치 생성 후 전환")} aria-label={t("새 브랜치 생성 후 전환")} disabled={busy || !workspace.canSwitch || !newBranch.trim()}><Plus size={15} /></button>
        </form>
        {!!chat && !!otherWorktrees.length && <div className="git-external-worktree">
          <select aria-label={t("옮길 작업 폴더 선택")} value={externalPath} disabled={busy} onChange={(event) => setExternalPath(event.target.value)}><option value="">{t("다른 작업 폴더로 옮기기")}</option>{otherWorktrees.map((item: Json) => <option key={item.path} value={item.path}>{item.branch || "detached"} · {item.path}</option>)}</select>
          <button type="button" className="icon-button" title={t("채팅을 선택한 폴더로 옮기기")} aria-label={t("채팅을 선택한 폴더로 옮기기")} disabled={busy || !externalPath} onClick={() => void moveChat()}><FolderInput size={15} /></button>
        </div>}
      </div>
      {!!chat && !!externalPath && !workspace.move && <span className="git-branch-note">{t("대화는 이어지고 터미널만 새 폴더에서 다시 켜집니다. 일하는 중이면 끝난 뒤에 옮깁니다.")}</span>}
      {workspace.move?.status === "pending" && <span className="git-branch-note">{t("일이 끝나면 옮깁니다: {path}", { path: workspace.move.path })} <button type="button" disabled={busy} onClick={() => void moveChat(true)}>{t("취소")}</button></span>}
      {workspace.move?.status === "failed" && <span className="git-branch-error">{t("옮기지 못했습니다: {error}", { error: workspace.move.error })}</span>}
      {!workspace.canSwitch && <span className="git-branch-note">{t("브랜치 전환은 터미널을 종료한 뒤 할 수 있습니다.")}</span>}
      {error && <span className="git-branch-error" title={error}>{error}</span>}
    </div>}
  </section>;
}
