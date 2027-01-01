import React, { useEffect, useMemo, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { api } from "../../api";
import { LoadingState } from "../../components/LoadingState";
import { copyAndReport } from "../../lib/clipboard";
import type { Json } from "../../types";
import { PROVIDER_OPTIONS, type Provider } from "../../../shared/providers";
import { serverLabel, t } from "../../lib/i18n";
import { mcpForm, mcpSaveBody, savedMcpForm, type McpEdits, type McpForm } from "./mcp-form";

type ToolKind = "commands" | "skills" | "marketplace" | "mcp";

const KINDS: Array<{ id: ToolKind; label: string }> = [
  { id: "commands", label: "Commands" },
  { id: "skills", label: "Skills" },
  { id: "marketplace", label: "Marketplace" },
  { id: "mcp", label: "MCP" },
];

// 도구 상태의 이름. 모르는 상태는 그대로 보인다.
const toolStatusLabel = (status: string): string => ({
  active: t("활성"),
  disabled: t("비활성"),
  needs_auth: t("인증 필요"),
  error: t("오류"),
  incompatible: t("호환 안 됨"),
  not_installed: t("미설치"),
} as Record<string, string>)[status] || status;

function detailRows(item: Json): React.ReactElement {
  const details = item.details || {};
  return <dl className="tool-detail-list">
    <dt>Provider</dt><dd><span className={`provider ${item.provider}`}>{item.provider}</span></dd>
    <dt>{t("상태")}</dt><dd><span className={`tool-status ${item.status}`}>{toolStatusLabel(item.status)}</span></dd>
    <dt>Scope</dt><dd>{item.scope}</dd>
    <dt>{t("출처")}</dt><dd>{item.source || "-"}</dd>
    {item.command && <><dt>{t("명령")}</dt><dd><code>{item.command}</code></dd></>}
    {item.template && <><dt>{t("입력 템플릿")}</dt><dd><code>{item.template}</code></dd></>}
    {Object.keys(details).map((key) => <React.Fragment key={key}><dt>{key}</dt><dd>{Array.isArray(details[key]) ? details[key].join(", ") || "-" : String(details[key] ?? "-")}</dd></React.Fragment>)}
  </dl>;
}

// MCP 서버 추가·수정·삭제·활성화 조작을 담당하는 편집 폼이다. 새 서버를 더할 때는 selected가 null이다.
// 고친 칸만 기억하고 나머지는 늘 selected를 보인다. 그래서 저장하거나 새로고침하면 폼이 파일의 지금 값으로 바뀐다.
function McpEditor({ provider, project, selected, reload, cancelCreate }: { provider: Provider; project: Json | null; selected: Json | null; reload: () => Promise<void>; cancelCreate: () => void }): React.ReactElement {
  const [name, setName] = useState("");
  const [edits, setEdits] = useState<McpEdits>({});
  const [status, setStatus] = useState("");
  const saved = savedMcpForm(selected);
  const { form } = mcpForm(saved, edits);
  const change = (key: keyof McpForm, to: string | boolean): void => setEdits((current) => ({ ...current, [key]: { from: saved[key], to } }));

  async function save(): Promise<void> {
    setStatus(t("저장 중..."));
    try {
      const body = JSON.stringify({ provider, projectId: project?.id, name: selected?.name ?? name, ...mcpSaveBody(selected, edits) });
      if (!selected) await api("/tools/mcp", { method: "POST", body });
      else await api(`/tools/mcp/${selected.provider}/${selected.scope}/${encodeURIComponent(selected.name)}`, { method: "PUT", body });
      await reload();
      // 저장한 칸을 비워 비밀값이 화면에 남지 않게 한다. 저장하는 사이에 더 고친 칸은 둔다.
      setEdits((current) => Object.fromEntries(Object.entries(current).filter(([key, edit]) => edit !== edits[key as keyof McpForm])));
      cancelCreate();
      setStatus(t("저장했습니다."));
    } catch (error: any) {
      setStatus(error?.message || t("저장에 실패했습니다."));
    }
  }

  async function toggle(): Promise<void> {
    if (!selected) return;
    setStatus(t("변경 중..."));
    try {
      await api(`/tools/mcp/${selected.provider}/${selected.scope}/${encodeURIComponent(selected.name)}/toggle`, { method: "POST", body: JSON.stringify({ projectId: project?.id, enabled: !saved.enabled }) });
      setEdits(({ enabled: _toggled, ...rest }) => rest);
      await reload();
      setStatus(t("변경했습니다."));
    } catch (error: any) {
      setStatus(error?.message || t("변경에 실패했습니다."));
    }
  }

  async function remove(): Promise<void> {
    if (!selected || !window.confirm(t("{name} MCP 서버를 삭제할까요?", { name: selected.name }))) return;
    setStatus(t("삭제 중..."));
    try {
      const query = project?.id ? `?projectId=${project.id}` : "";
      await api(`/tools/mcp/${selected.provider}/${selected.scope}/${encodeURIComponent(selected.name)}${query}`, { method: "DELETE" });
      await reload();
      cancelCreate();
    } catch (error: any) {
      setStatus(error?.message || t("삭제에 실패했습니다."));
    }
  }

  const empty = "{}";
  const envHint = saved.env ? t("기존 env keys: {keys}. 비워두면 보존되고, {empty}를 적으면 모두 지웁니다.", { keys: saved.env, empty }) : t("예: {example}", { example: "{\"TOKEN\":\"...\"}" });
  const headerHint = saved.headers ? t("기존 header keys: {keys}. 비워두면 보존되고, {empty}를 적으면 모두 지웁니다.", { keys: saved.headers, empty }) : t("예: {example}", { example: "{\"Authorization\":\"Bearer ...\"}" });

  // URL이나 command를 먼저 누르는 흐름에 맞춰 transport를 자동 보정한다. sse·ws 서버의 URL을 눌러도 http로 바꾸지 않는다.
  function activateTransport(next: "stdio" | "http"): void {
    if ((form.transport === "stdio") !== (next === "stdio")) change("transport", next === "http" && saved.transport !== "stdio" ? saved.transport : next);
  }

  return <form className="mcp-editor" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <div className="mcp-editor-grid">
      <label>{t("이름")}<input value={selected?.name ?? name} disabled={!!selected} onChange={(event) => setName(event.target.value)} placeholder="github" /></label>
      <label>Transport<select value={form.transport} onChange={(event) => change("transport", event.target.value)}><option value="stdio">stdio</option><option value="http">http</option><option value="sse">sse</option><option value="ws">ws</option></select></label>
      <label className="span-2">Command<input value={form.command} onFocus={() => activateTransport("stdio")} onChange={(event) => { activateTransport("stdio"); change("command", event.target.value); }} placeholder="npx" /></label>
      <label className="span-2">Args<input value={form.args} onFocus={() => activateTransport("stdio")} onChange={(event) => { activateTransport("stdio"); change("args", event.target.value); }} placeholder="-y @modelcontextprotocol/server-github" /></label>
      <label className="span-2">URL<input value={form.url} onFocus={() => activateTransport("http")} onChange={(event) => { activateTransport("http"); change("url", event.target.value); }} placeholder="https://example.com/mcp" /></label>
      <label className="span-2">CWD<input value={form.cwd} onChange={(event) => change("cwd", event.target.value)} placeholder="/path/to/project" /></label>
      <label className="span-2">Env JSON<textarea value={form.env} onChange={(event) => change("env", event.target.value)} placeholder={envHint} rows={3} /></label>
      <label className="span-2">Headers JSON<textarea value={form.headers} onFocus={() => activateTransport("http")} onChange={(event) => { activateTransport("http"); change("headers", event.target.value); }} placeholder={headerHint} rows={3} /></label>
      {provider === "claude" ? <span className="inline-status">{t("Claude MCP는 공식 설정상 비활성 토글 대신 삭제/재추가로 관리합니다.")}</span> : <label className="mcp-enabled"><input type="checkbox" checked={form.enabled} onChange={(event) => change("enabled", event.target.checked)} />{t("활성화")}</label>}
    </div>
    <div className="tool-actions">
      <button className="primary" type="submit">{selected ? t("저장") : t("추가")}</button>
      {/* Claude를 뺀 공급자는 설정 파일의 활성 토글을 지원하고 Claude만 삭제/재추가다. "codex가 아니면 Claude"로 묶으면 Grok이 Claude 취급된다. */}
      {selected && provider !== "claude" && <button type="button" onClick={() => void toggle()}>{saved.enabled ? t("비활성화") : t("활성화")}</button>}
      {selected && <button className="danger" type="button" onClick={() => void remove()}>{t("삭제")}</button>}
      {!selected && <button type="button" onClick={cancelCreate}>{t("취소")}</button>}
      {provider === "antigravity" && <span className="inline-status">{t("agy는 비밀값 참조를 지원하지 않아 Env·Headers 값이 agy 설정 파일에 그대로 저장됩니다.")}</span>}
      {status && <span className="inline-status">{status}</span>}
    </div>
  </form>;
}

export function ToolsView({ project }: { project: Json | null }): React.ReactElement {
  const [provider, setProvider] = useState<Provider>("claude");
  const [kind, setKind] = useState<ToolKind>("commands");
  const [items, setItems] = useState<Json[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [creatingMcp, setCreatingMcp] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");

  // 현재 프로젝트 기준 도구 카탈로그를 읽고 최초 응답 전 상태를 실제 빈 결과와 구분한다.
  async function load(): Promise<void> {
    setLoading(true);
    setError("");
    try {
      const params = project?.id ? `?projectId=${project.id}` : "";
      const data = await api(`/tools/catalog${params}`);
      setItems((data.items || []).map((item: Json) => ({ ...item, description: serverLabel(item.description) })));
      setLoaded(true);
    } catch (caught: any) {
      setError(caught?.message || t("도구 목록을 불러오지 못했습니다."));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setItems([]);
    setLoaded(false);
    void load();
  }, [project?.id]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return items.filter((item) => item.provider === provider && item.kind === kind)
      .filter((item) => !needle || `${item.name} ${item.description} ${item.source}`.toLowerCase().includes(needle));
  }, [items, provider, kind, query]);
  const selected = filtered.find((item) => item.id === selectedId) || filtered[0] || null;
  const selectedMcpReadOnly = !creatingMcp && selected?.kind === "mcp" && selected?.details?.readOnly === true;
  useEffect(() => { setSelectedId(""); setCreatingMcp(false); }, [provider, kind, query, project?.id]);
  useEffect(() => { setCopyStatus(""); }, [selected?.id]);

  return <section className="tools-shell">
    <div className="section-head"><div><h2>{t("도구")}</h2></div><div className="action-row">{kind === "mcp" && <button type="button" className="primary" onClick={() => setCreatingMcp(true)}>{t("새 MCP")}</button>}<button type="button" disabled={loading} onClick={() => void load()}>{loading && <LoaderCircle className="spin" size={14} aria-hidden="true" />}{loading ? t("불러오는 중") : t("새로고침")}</button></div></div>
    <div className="tools-toolbar">
      <div className="segmented">{PROVIDER_OPTIONS.map((item) => <button key={item.id} type="button" className={provider === item.id ? "active" : ""} onClick={() => setProvider(item.id)}>{item.label}</button>)}</div>
      <div className="segmented">{KINDS.map((item) => <button key={item.id} type="button" className={kind === item.id ? "active" : ""} onClick={() => setKind(item.id)}>{item.label}</button>)}</div>
      <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("검색")} />
    </div>
    {error && <p className="global-error">{error}</p>}
    <div className="tools-grid">
      {loading && !loaded ? <LoadingState label={t("도구 목록 불러오는 중")} /> : !loaded
        ? <div className="resource-empty">{t("도구 목록을 불러오지 못했습니다.")}</div>
        : <><aside className="tool-list">
        {!filtered.length && <p className="muted">{t("이 provider에서 표시할 항목이 없습니다.")}</p>}
        {filtered.map((item) => <button key={item.id} type="button" className={`tool-row ${!creatingMcp && selected?.id === item.id ? "active" : ""}`} onClick={() => { setCreatingMcp(false); setSelectedId(item.id); }}>
          <span className={`provider ${item.provider}`}>{item.provider}</span>
          <strong>{item.label}</strong>
          <small>{item.description}</small>
          <span className={`tool-status ${item.status}`}>{toolStatusLabel(item.status)}</span>
        </button>)}
      </aside>
      <section className="tool-detail">
        {creatingMcp || selected ? <>
          <div className="tool-detail-head"><div><h3>{creatingMcp ? t("새 {provider} MCP", { provider }) : selected.label}</h3></div>{!creatingMcp && selected && <span className={`tool-status ${selected.status}`}>{toolStatusLabel(selected.status)}</span>}</div>
          {!creatingMcp && selected && <p>{selected.description}</p>}
          {!creatingMcp && selected && detailRows(selected)}
          {kind === "mcp" && !selectedMcpReadOnly && <McpEditor key={creatingMcp ? "new" : selected?.id} provider={provider} project={project} selected={creatingMcp ? null : selected} reload={load} cancelCreate={() => setCreatingMcp(false)} />}
          <div className="tool-actions">
            {!creatingMcp && selected?.kind === "commands" && selected.template && <button type="button" onClick={() => void copyAndReport(selected.template, t("복사했습니다."), setCopyStatus)}>{t("템플릿 복사")}</button>}
            {copyStatus && <span className="inline-status" role="status">{copyStatus}</span>}
            {kind === "mcp" && selectedMcpReadOnly && <span className="inline-status">{selected?.scope === "project" ? t("여기서 고칠 수 없는 MCP 서버입니다. 설정 파일을 직접 고쳐주세요.") : t("이 항목은 provider CLI가 보고한 연결 상태입니다. 설정 편집은 아직 CLI/공급자 쪽에서 처리하세요.")}</span>}
            {kind === "mcp" && !selectedMcpReadOnly && <span className="inline-status">{t("기존 env/header 값은 웹에 표시하지 않습니다. 값을 바꾸려면 JSON으로 새로 입력하세요.")}</span>}
            {!creatingMcp && selected?.kind === "marketplace" && <span className="inline-status">{t("설치·제거는 다음 단계에서 provider CLI 위임 작업으로 연결합니다.")}</span>}
          </div>
        </> : <p className="muted">{t("항목을 선택하세요.")}</p>}
      </section>
      </>}
    </div>
  </section>;
}
