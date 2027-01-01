import React, { useEffect, useRef, useState } from "react";
import { apiOn, getActiveFederationNode } from "../../api";
import type { Json } from "../../types";
import { SharedMemoryPanel } from "./SharedMemoryPanel";
import { saveUnlessChanged } from "../../lib/save-unless-changed";
import { t } from "../../lib/i18n";

// 받아서 보여 주는 지침. base는 받은 때의 파일 시각이며, 파일이 없으면 null이고 알려 주지 않는 이전 버전이면 없다.
interface OpenedInstruction { target: string; id: number; content: string; base?: string | null }

// 프로젝트·전역 지침 파일을 허용 목록 안에서 편집한다.
export function InstructionsView({ project, chat, canManage = false }: { project: Json | null; chat?: Json | null; canManage?: boolean }): React.ReactElement {
  const [scope, setScope] = useState("project");
  const [catalog, setCatalog] = useState<Json>({ project: [], global: [] });
  const [name, setName] = useState("AGENTS.md");
  const [opened, setOpened] = useState<OpenedInstruction | null>(null);
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  // 기다리는 사이 다른 컴퓨터로 바꿔도 이 화면이 열린 컴퓨터에 저장한다(#308).
  const [nodeId] = useState(getActiveFederationNode);
  const lastOpened = useRef(0);
  const query = new URLSearchParams({ scope, name, ...(project ? { projectId: String(project.id) } : {}), ...(chat?.id ? { chatId: String(chat.id) } : {}) }).toString();
  const selectable = scope !== "project" || !!project;
  // 고른 파일의 내용을 받기 전에는 앞 파일의 글을 보이지도 저장하지도 않는다(#398).
  const shown = opened?.target === query ? opened : null;
  // 답을 기다리는 사이 무엇을 보고 있는지 알기 위한 값. 화면이 닫히면 비운다.
  const now = useRef<{ target: string; shown: OpenedInstruction | null } | null>(null);
  useEffect(() => { now.current = { target: query, shown }; });
  useEffect(() => () => { now.current = null; }, []);

  const call = (path: string, options?: RequestInit): Promise<any> => apiOn(nodeId, path, options);
  const failure = (error: unknown, fallback: string): string => error instanceof Error && error.message ? error.message : fallback;

  useEffect(() => { void call("/instructions/catalog").then(setCatalog, (error) => setStatus(failure(error, t("불러오지 못했습니다.")))); }, []);
  useEffect(() => {
    setOpened(null);
    setLoadError("");
    if (!selectable) return;
    let active = true;
    void call(`/instructions?${query}`).then(
      (data) => { if (active) setOpened({ target: query, id: ++lastOpened.current, content: data.content, base: data.modifiedAt }); },
      (error) => { if (active) setLoadError(failure(error, t("불러오지 못했습니다."))); },
    );
    return () => { active = false; };
  }, [query, selectable, reload]);

  // 보고 있는 지침을 저장한다. 저장하는 사이 더 쓴 글이나 새로 연 파일은 건드리지 않는다.
  async function save(): Promise<void> {
    if (!shown) return;
    const { id } = shown;
    const active = (): boolean => now.current?.shown?.id === id;
    let content = shown.content;
    setSaving(true);
    setStatus("");
    try {
      const saved = await saveUnlessChanged<Json, string | null | undefined>({
        name,
        base: shown.base,
        // 이 화면은 쓰던 글을 남기지 않으므로, 떠난 뒤에도 묻고 실패를 알린다.
        draftKept: () => false,
        put: (modifiedAt) => {
          if (active()) content = now.current!.shown!.content;
          return call("/instructions", { method: "PUT", body: JSON.stringify({ scope, name, projectId: project?.id, chatId: chat?.id, content, modifiedAt }) });
        },
        readBase: async () => (await call(`/instructions?${query}`)).modifiedAt,
      });
      if (!saved || !active()) return;
      setOpened((current) => current?.id === id ? { ...current, base: saved.modifiedAt } : current);
      setStatus(now.current?.shown?.content === content ? t("저장했습니다.") : t("저장했습니다. 그 뒤에 쓴 글은 아직 저장하지 않았습니다."));
    } catch (error) {
      const message = failure(error, t("저장하지 못했습니다."));
      if (active()) setStatus(message); else window.alert(`${name}: ${t("저장하지 못했습니다.")}\n${message}`);
    } finally {
      setSaving(false);
    }
  }
  // CLAUDE.md가 공통 AGENTS.md를 읽도록 import 구문을 생성한다.
  async function unifyInstructions(): Promise<void> {
    setStatus("");
    try {
      const data = await call("/instructions/unify", { method: "POST", body: JSON.stringify({ scope, projectId: project?.id, chatId: chat?.id }) });
      if (now.current?.target !== query) return;
      setName(data.name);
      setReload((count) => count + 1);
      setStatus(data.saved ? t("CLAUDE.md에 AGENTS.md import를 추가했습니다.") : t("이미 AGENTS.md import가 설정되어 있습니다."));
    } catch (error) {
      if (now.current?.target === query) setStatus(failure(error, t("저장하지 못했습니다.")));
    }
  }
  return <><SharedMemoryPanel key={project?.id ?? 0} project={project?.projectless ? null : project} canManage={canManage} /><section className="panel editor-panel"><div className="section-head"><div><h2>{t("지침")}</h2><p>{t("AI가 작업 전에 읽는 지침 파일을 고칩니다. 프로젝트의 AGENTS.md는 Codex, agy, Grok이 함께 읽습니다. 끈 공급자의 파일은 숨깁니다.")}</p></div><div className="action-row"><button type="button" onClick={() => void unifyInstructions()} disabled={!selectable || saving}>{t("AGENTS.md 공통화")}</button><button type="button" className="primary" onClick={() => void save()} disabled={!shown || saving}>{saving ? t("저장 중...") : t("저장")}</button></div></div>
    <div className="editor-toolbar"><select aria-label={t("범위")} value={scope} disabled={saving} onChange={(event) => { setStatus(""); setScope(event.target.value); setName(catalog[event.target.value]?.[0] ?? "AGENTS.md"); }}><option value="project">{t("프로젝트")}</option><option value="global">{t("전역")}</option></select><select aria-label={t("지침")} value={name} disabled={saving} onChange={(event) => { setStatus(""); setName(event.target.value); }}>{(catalog[scope] || []).map((item: string) => <option key={item}>{item}</option>)}</select>{status && <span className="inline-status" role="status">{status}</span>}</div>
    {loadError && <div className="error" role="alert">{loadError} <button type="button" onClick={() => setReload((count) => count + 1)}>{t("다시 시도")}</button></div>}
    <textarea className="code-editor" aria-label={t("{name} 내용 편집", { name })} value={shown?.content ?? ""} disabled={!shown} placeholder={selectable && !shown && !loadError ? t("불러오는 중...") : undefined} onChange={(event) => { const content = event.target.value; setOpened((current) => current && { ...current, content }); }} spellCheck={false} />
  </section></>;
}
