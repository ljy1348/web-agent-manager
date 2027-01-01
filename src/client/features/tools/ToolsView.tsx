import React, { useEffect, useMemo, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { api } from "../../api";
import { LoadingState } from "../../components/LoadingState";
import { copyAndReport } from "../../lib/clipboard";
import type { Json } from "../../types";
import { PROVIDER_OPTIONS, type Provider } from "../../../shared/providers";
import { serverLabel, t } from "../../lib/i18n";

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

// MCP env/header 입력을 문자열 key/value JSON 객체로 검증한다.
function parseJsonField(value: string, label: string): Record<string, string> | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = JSON.parse(trimmed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(t("{name}는 JSON 객체여야 합니다.", { name: label }));
  for (const [key, entry] of Object.entries(parsed)) {
    if (!key || typeof entry !== "string") throw new Error(t("{name}는 문자열 key/value만 지원합니다.", { name: label }));
  }
  return parsed as Record<string, string>;
}

// 실행 인자를 한 줄로 보인다.
const argsText = (args: unknown): string => Array.isArray(args) ? args.join(" ") : "";

// 지금 설정을 편집 폼의 값으로 바꾼다. 저장할 때 무엇을 바꿨는지 이것과 견준다.
function mcpForm(selected: Json | null): { transport: string; command: string; args: string; cwd: string; url: string; enabled: boolean } {
  const config = selected?.details?.config || {};
  return {
    transport: String(config.type || config.transport || (config.url ? "http" : "stdio")), command: String(config.command || ""), args: argsText(config.args),
    cwd: String(config.cwd || ""), url: String(config.url || ""), enabled: config.enabled !== false && selected?.status !== "disabled",
  };
}

// MCP 서버 추가·수정·삭제·활성화 조작을 담당하는 편집 폼이다.
function McpEditor({ provider, project, selected, creating, reload, cancelCreate }: { provider: Provider; project: Json | null; selected: Json | null; creating: boolean; reload: () => Promise<void>; cancelCreate: () => void }): React.ReactElement {
  const config = selected?.details?.config || {};
  const [name, setName] = useState("");
  const [transport, setTransport] = useState("stdio");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [cwd, setCwd] = useState("");
  const [url, setUrl] = useState("");
  const [env, setEnv] = useState("");
  const [headers, setHeaders] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [status, setStatus] = useState("");

  useEffect(() => {
    setName(creating ? "" : selected?.name || "");
    const form = mcpForm(selected);
    setTransport(form.transport);
    setCommand(form.command);
    setArgs(form.args);
    setCwd(form.cwd);
    setUrl(form.url);
    setEnv("");
    setHeaders("");
    setEnabled(form.enabled);
    setStatus("");
  }, [selected?.id, creating]);

  async function save(): Promise<void> {
    setStatus(t("저장 중..."));
    try {
      const before = mcpForm(selected);
      const now = { transport, command, args, cwd, url, enabled };
      const secrets = { env: parseJsonField(env, "env"), headers: parseJsonField(headers, "headers") };
      const body = {
        provider,
        projectId: project?.id,
        name,
        transport,
        command,
        // 고치지 않았으면 받은 그대로 보낸다. 다시 나누면 띄어쓰기가 든 인자가 갈라진다.
        args: args === before.args && Array.isArray(config.args) ? config.args : args.split(/\s+/).map((item) => item.trim()).filter(Boolean),
        cwd,
        url,
        enabled,
        ...secrets,
        // 바꾼 항목만 고치게 한다. 이것을 모르는 이전 버전의 컴퓨터를 위해 값은 모두 보낸다.
        changed: [...Object.keys(now), ...Object.keys(secrets)].filter((key) => key in secrets ? secrets[key as keyof typeof secrets] !== undefined : now[key as keyof typeof now] !== before[key as keyof typeof before]),
      };
      if (creating || !selected) await api("/tools/mcp", { method: "POST", body: JSON.stringify(body) });
      else await api(`/tools/mcp/${selected.provider}/${selected.scope}/${encodeURIComponent(selected.name)}`, { method: "PUT", body: JSON.stringify(body) });
      await reload();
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
      await api(`/tools/mcp/${selected.provider}/${selected.scope}/${encodeURIComponent(selected.name)}/toggle`, { method: "POST", body: JSON.stringify({ projectId: project?.id, enabled: !enabled }) });
      setEnabled(!enabled);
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

  const envHint = selected?.details?.envKeys?.length ? t("기존 env keys: {keys}. 비워두면 보존됩니다.", { keys: selected.details.envKeys.join(", ") }) : t("예: {example}", { example: "{\"TOKEN\":\"...\"}" });
  const headerHint = selected?.details?.headerKeys?.length ? t("기존 header keys: {keys}. 비워두면 보존됩니다.", { keys: selected.details.headerKeys.join(", ") }) : t("예: {example}", { example: "{\"Authorization\":\"Bearer ...\"}" });

  // URL이나 command를 먼저 누르는 흐름에 맞춰 transport를 자동 보정한다.
  function activateTransport(nextTransport: "stdio" | "http"): void {
    if (transport !== nextTransport) setTransport(nextTransport);
  }

  return <form className="mcp-editor" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <div className="mcp-editor-grid">
      <label>{t("이름")}<input value={name} disabled={!creating && !!selected} onChange={(event) => setName(event.target.value)} placeholder="github" /></label>
      <label>Transport<select value={transport} onChange={(event) => setTransport(event.target.value)}><option value="stdio">stdio</option><option value="http">http</option><option value="sse">sse</option><option value="ws">ws</option></select></label>
      <label className="span-2">Command<input value={command} onFocus={() => activateTransport("stdio")} onChange={(event) => { activateTransport("stdio"); setCommand(event.target.value); }} placeholder="npx" /></label>
      <label className="span-2">Args<input value={args} onFocus={() => activateTransport("stdio")} onChange={(event) => { activateTransport("stdio"); setArgs(event.target.value); }} placeholder="-y @modelcontextprotocol/server-github" /></label>
      <label className="span-2">URL<input value={url} onFocus={() => activateTransport("http")} onChange={(event) => { activateTransport("http"); setUrl(event.target.value); }} placeholder="https://example.com/mcp" /></label>
      <label className="span-2">CWD<input value={cwd} onChange={(event) => setCwd(event.target.value)} placeholder="/path/to/project" /></label>
      <label className="span-2">Env JSON<textarea value={env} onChange={(event) => setEnv(event.target.value)} placeholder={envHint} rows={3} /></label>
      <label className="span-2">Headers JSON<textarea value={headers} onFocus={() => activateTransport("http")} onChange={(event) => { activateTransport("http"); setHeaders(event.target.value); }} placeholder={headerHint} rows={3} /></label>
      {provider === "claude" ? <span className="inline-status">{t("Claude MCP는 공식 설정상 비활성 토글 대신 삭제/재추가로 관리합니다.")}</span> : <label className="mcp-enabled"><input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />{t("활성화")}</label>}
    </div>
    <div className="tool-actions">
      <button className="primary" type="submit">{creating ? t("추가") : t("저장")}</button>
      {/* Claude를 뺀 공급자는 설정 파일의 활성 토글을 지원하고 Claude만 삭제/재추가다. "codex가 아니면 Claude"로 묶으면 Grok이 Claude 취급된다. */}
      {!creating && selected && provider !== "claude" && <button type="button" onClick={() => void toggle()}>{enabled ? t("비활성화") : t("활성화")}</button>}
      {!creating && selected && <button className="danger" type="button" onClick={() => void remove()}>{t("삭제")}</button>}
      {creating && <button type="button" onClick={cancelCreate}>{t("취소")}</button>}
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
          {kind === "mcp" && !selectedMcpReadOnly && <McpEditor provider={provider} project={project} selected={creatingMcp ? null : selected} creating={creatingMcp} reload={load} cancelCreate={() => setCreatingMcp(false)} />}
          <div className="tool-actions">
            {!creatingMcp && selected?.kind === "commands" && selected.template && <button type="button" onClick={() => void copyAndReport(selected.template, t("복사했습니다."), setCopyStatus)}>{t("템플릿 복사")}</button>}
            {copyStatus && <span className="inline-status" role="status">{copyStatus}</span>}
            {kind === "mcp" && selectedMcpReadOnly && <span className="inline-status">{t("이 항목은 provider CLI가 보고한 연결 상태입니다. 설정 편집은 아직 CLI/공급자 쪽에서 처리하세요.")}</span>}
            {kind === "mcp" && !selectedMcpReadOnly && <span className="inline-status">{t("기존 env/header 값은 웹에 표시하지 않습니다. 값을 바꾸려면 JSON으로 새로 입력하세요.")}</span>}
            {!creatingMcp && selected?.kind === "marketplace" && <span className="inline-status">{t("설치·제거는 다음 단계에서 provider CLI 위임 작업으로 연결합니다.")}</span>}
          </div>
        </> : <p className="muted">{t("항목을 선택하세요.")}</p>}
      </section>
      </>}
    </div>
  </section>;
}
