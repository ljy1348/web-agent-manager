import React, { useEffect, useState } from "react";
import { api } from "../../api";
import type { Json } from "../../types";
import { SharedMemoryPanel } from "./SharedMemoryPanel";
import { t } from "../../lib/i18n";

// 프로젝트·전역 지침 파일을 허용 목록 안에서 편집한다.
export function InstructionsView({ project, chat, canManage = false }: { project: Json | null; chat?: Json | null; canManage?: boolean }): React.ReactElement {
  const [scope, setScope] = useState("project");
  const [catalog, setCatalog] = useState<Json>({ project: [], global: [] });
  const [name, setName] = useState("AGENTS.md");
  const [content, setContent] = useState("");
  const [status, setStatus] = useState("");
  useEffect(() => { void api("/instructions/catalog").then(setCatalog); }, []);
  useEffect(() => { if (scope === "project" && !project) return; const query = new URLSearchParams({ scope, name, ...(project ? { projectId: String(project.id) } : {}), ...(chat?.id ? { chatId: String(chat.id) } : {}) }); void api(`/instructions?${query}`).then((data) => { setContent(data.content); setStatus(""); }); }, [scope, name, project?.id, chat?.id]);
  async function save(): Promise<void> {
    await api("/instructions", { method: "PUT", body: JSON.stringify({ scope, name, projectId: project?.id, chatId: chat?.id, content }) });
    setStatus(t("저장했습니다."));
  }
  // CLAUDE.md가 공통 AGENTS.md를 읽도록 import 구문을 생성한다.
  async function unifyInstructions(): Promise<void> {
    const data = await api("/instructions/unify", { method: "POST", body: JSON.stringify({ scope, projectId: project?.id, chatId: chat?.id }) });
    setName(data.name);
    setContent(data.content);
    setStatus(data.saved ? t("CLAUDE.md에 AGENTS.md import를 추가했습니다.") : t("이미 AGENTS.md import가 설정되어 있습니다."));
  }
  return <><SharedMemoryPanel key={project?.id ?? 0} project={project?.projectless ? null : project} canManage={canManage} /><section className="panel editor-panel"><div className="section-head"><div><h2>{t("지침")}</h2><p>{t("AI가 작업 전에 읽는 지침 파일을 고칩니다. 프로젝트의 AGENTS.md는 Codex, agy, Grok이 함께 읽습니다. 끈 공급자의 파일은 숨깁니다.")}</p></div><div className="action-row"><button type="button" onClick={unifyInstructions} disabled={scope === "project" && !project}>{t("AGENTS.md 공통화")}</button><button className="primary" onClick={save}>{t("저장")}</button></div></div><div className="editor-toolbar"><select value={scope} onChange={(event) => { setScope(event.target.value); setName(catalog[event.target.value]?.[0] ?? "AGENTS.md"); }}><option value="project">{t("프로젝트")}</option><option value="global">{t("전역")}</option></select><select value={name} onChange={(event) => setName(event.target.value)}>{(catalog[scope] || []).map((item: string) => <option key={item}>{item}</option>)}</select>{status && <span className="inline-status">{status}</span>}</div><textarea className="code-editor" value={content} onChange={(event) => setContent(event.target.value)} spellCheck={false} /></section></>;
}
