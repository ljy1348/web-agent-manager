import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { api } from "../../api";
import { useDialogHistory } from "../../lib/dialog-history";
import type { Json } from "../../types";
import { placeLabel } from "./AssignmentDialog";
import { formatDate, t, tLabel } from "../../lib/i18n";

const day = (value: string): string => formatDate(new Date(value), { year: "numeric", month: "long", day: "numeric" });

// 브랜치와 작업 폴더 이름. 커밋하지 않은 것까지 보는 곳은 작업 폴더라고 적는다(#262).
export function CodeOptions({ codes }: { codes: Json[] }): React.ReactElement {
  const current = codes.find((item) => item.current);
  return <><option value="">{`${t("이 채팅의 폴더")}${current?.branch ? ` · ${current.branch}` : ""}`}</option>
    {codes.filter((item) => !item.current).map((item) => <option key={item.id} value={item.id}>{[item.branch ?? item.folder?.split(/[\\/]/).at(-1), item.folder && t("작업 폴더"), item.committedAt && day(item.committedAt)].filter(Boolean).join(" · ")}</option>)}</>;
}

// 사본에 함께 들어갈 커밋하지 않은 파일과 고른 것. 여기에 없는 파일은 서버가 보내지 않는다.
// unconverted는 저장소에만 적힌 변환 때문에 고친 내용을 보내지 않는 파일 수다.
export interface ScanFileChoice { files: string[]; total: number; unconverted: number; failed: boolean; chosen: string[]; choose: (files: string[]) => void }

// 고른 코드의 커밋하지 않은 파일을 읽는다. 처음에는 모두 고른다. code가 null이면 읽지 않고, 읽는 중에는 null을 돌려준다.
export function useScanFiles(chatId: number, code: string | null): ScanFileChoice | null {
  const [state, setState] = useState<(Omit<ScanFileChoice, "choose"> & { code: string }) | null>(null);
  useEffect(() => {
    if (code === null) return;
    let current = true; setState(null);
    api(`/chats/${chatId}/security-scan/files?code=${encodeURIComponent(code)}`).then((data) => { if (current) setState({ code, files: data.files ?? [], total: data.total ?? 0, unconverted: data.unconverted ?? 0, failed: false, chosen: data.files ?? [] }); }).catch(() => { if (current) setState({ code, files: [], total: 0, unconverted: 0, failed: true, chosen: [] }); });
    return () => { current = false; };
  }, [chatId, code]);
  // 코드를 막 바꿨을 때 앞 폴더의 목록으로 시작하지 않게 한다.
  return state && state.code === code ? { ...state, choose: (chosen) => setState((now) => now && { ...now, chosen }) } : null;
}

// 커밋하지 않은 파일 목록을 보여 주고 뺄 것을 고르게 한다.
export function ScanFiles({ files }: { files: ScanFileChoice | null }): React.ReactElement | null {
  if (!files) return null;
  if (files.failed) return <p className="project-form-note assignment-warning" role="note">{t("커밋하지 않은 파일의 목록을 읽지 못해 커밋된 코드만 보냅니다.")}</p>;
  const unconverted = files.unconverted > 0 && <p className="project-form-note">{t("암호화 같은 변환을 쓰는 파일 {count}개는 커밋된 내용으로 보냅니다.", { count: files.unconverted })}</p>;
  if (!files.total) return unconverted || null;
  const left = files.total - files.chosen.length;
  return <>{unconverted}<details><summary>{left ? t("커밋하지 않은 파일 {count}개 중 {left}개 뺌", { count: files.total, left }) : t("커밋하지 않은 파일 {count}개도 보냅니다", { count: files.total })}</summary><div className="scan-files">
    <button type="button" onClick={() => files.choose(files.chosen.length < files.files.length ? files.files : [])}>{files.chosen.length < files.files.length ? t("모두 넣기") : t("모두 빼기")}</button>
    {files.files.map((file) => <label className="check-row" key={file}><input type="checkbox" checked={files.chosen.includes(file)} onChange={(event) => files.choose(event.target.checked ? [...files.chosen, file] : files.chosen.filter((item) => item !== file))} /><span>{file}</span></label>)}
    {files.total > files.files.length && <p className="project-form-note">{t("너무 많아 {count}개만 보여 주고 보냅니다. 나머지도 보내려면 필요 없는 파일을 .gitignore에 적어 줄이거나, Git을 쓰는 폴더면 먼저 커밋해 주세요.", { count: files.files.length })}</p>}
  </div></details></>;
}

// 취약점을 검사할 범위, 깊이, 컴퓨터를 정하는 창(#213).
export function SecurityScanDialog({ chatId, code = "", providers, onClose, onStarted }: { chatId: number; code?: string; providers: Json[]; onClose: () => void; onStarted: (scan: Json) => void }): React.ReactElement {
  const [options, setOptions] = useState<Json | null>(null);
  const [form, setForm] = useState({ code: "", scope: "all", depth: "normal", place: "", finders: [] as string[], judge: "" });
  const files = useScanFiles(chatId, options ? form.code : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dismiss = useDialogHistory(true, onClose, "security-scan");
  const change = (values: Partial<typeof form>): void => setForm((current) => ({ ...current, ...values }));
  useEffect(() => {
    let current = true;
    api(`/chats/${chatId}/security-scan/options`).then((data) => { if (!current) return; setOptions(data); change({ finders: data.finders ?? [], code: data.codes?.some((item: Json) => item.id === code) ? code : "" }); }).catch((caught) => { if (current) setError(caught instanceof Error ? caught.message : t("설정을 불러오지 못했습니다.")); });
    return () => { current = false; };
  }, [chatId]);
  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault(); setBusy(true); setError("");
    try { onStarted((await api(`/chats/${chatId}/security-scan`, { method: "POST", body: JSON.stringify({ ...form, files: files?.chosen ?? [], finder: form.finders[0] ?? "" }) })).scan); dismiss(); } catch (caught) { setError(caught instanceof Error ? caught.message : t("시작하지 못했습니다.")); setBusy(false); }
  }
  const areas = options?.depths.find((item: Json) => item.id === form.depth)?.areas;
  return createPortal(<div className="modal-backdrop" role="presentation">
    <section className="repository-project-dialog assignment-dialog" role="dialog" aria-modal="true" aria-labelledby="security-scan-title">
      <header><h2 id="security-scan-title">{t("취약점 검사")}</h2><button type="button" className="icon-button" aria-label={t("닫기")} disabled={busy} onClick={() => dismiss()}><X size={18} aria-hidden="true" /></button></header>
      {!options ? <p className="muted assignment-loading" role={error ? "alert" : "status"}>{error || t("불러오는 중…")}</p> : <form className="project-form" onSubmit={(event) => void submit(event)}>
        {options.codes?.length > 1 && <label>{t("검사할 코드")}<select value={form.code} onChange={(event) => change({ code: event.target.value })}><CodeOptions codes={options.codes} /></select></label>}
        {options.code && !form.code && <p className="project-form-note">{t("검사할 코드: {branch} · 마지막 커밋 {date}", { branch: options.code.branch ?? t("브랜치 없음"), date: day(options.code.committedAt) })}</p>}
        {!form.code && options.code?.newer && <p className="project-form-note assignment-warning" role="note">{t("오래된 코드입니다. {branch}에 {count}개 커밋이 더 있습니다({date}). 이미 고친 문제가 다시 나올 수 있으니 이 폴더를 업데이트하거나 위에서 새 코드를 고르세요.", { branch: options.code.newer.branch, count: options.code.newer.commits, date: day(options.code.newer.committedAt) })}</p>}
        <ScanFiles files={files} />
        <div className="assignment-columns">
          <label>{t("범위")}<select value={form.scope} onChange={(event) => change({ scope: event.target.value })}><option value="all">{t("전체 코드")}</option><option value="recent">{t("최근 바뀐 코드")}</option></select></label>
          <label>{t("깊이")}<select value={form.depth} onChange={(event) => change({ depth: event.target.value })}>{options.depths.map((item: Json) => <option key={item.id} value={item.id}>{tLabel(item.label)}</option>)}</select></label>
        </div>
        <label>{t("검사할 컴퓨터")}<select value={form.place} onChange={(event) => change({ place: event.target.value })}>{[{ id: "", name: t("이 컴퓨터"), online: true, docker: options.localDocker }, ...options.computers].map((item: Json) => <option key={item.id} value={item.id} disabled={!item.online || item.outdated}>{placeLabel(item, true)}</option>)}</select></label>
        <fieldset className="scan-finders"><legend>{t("찾을 모델 (여러 개 가능)")}</legend>{providers.map((item) => <label className="check-row" key={item.id}><input type="checkbox" checked={form.finders.includes(item.id)} onChange={(event) => change({ finders: event.target.checked ? [...form.finders, item.id] : form.finders.filter((id) => id !== item.id) })} />{item.label}</label>)}</fieldset>
        {providers.filter((item) => options.declined?.includes(item.id)).map((item) => <p className="project-form-note" key={item.id}>{t("{model}: 지난 검사에서 취약점 찾기를 거절했습니다.", { model: item.label })}</p>)}
        <details><summary>{t("세부 설정")}</summary><div className="assignment-more"><div className="assignment-columns">
          <label>{t("확인할 모델")}<select value={form.judge} onChange={(event) => change({ judge: event.target.value })}><option value="">{t("자동 (찾거나 고친 쪽과 다른 모델)")}</option>{providers.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
        </div></div></details>
        <p className="project-form-note">{areas === 1 ? t("한 번에 전체를 찾고, 찾은 것은 다른 모델이 확인합니다. 깊을수록, 모델이 많을수록 사용량이 늘어납니다.") : t("먼저 정리한 뒤 최대 {count}개 분야로 나눠 찾고, 찾은 것은 다른 모델이 확인합니다. 깊을수록, 모델이 많을수록 사용량이 늘어납니다.", { count: areas })}</p>
        <p className="project-form-note">{t("이 프로젝트의 사본만 검사합니다. 커밋하지 않은 파일도 넣고, .gitignore에 있는 파일과 .env·키처럼 이름이 비밀 파일로 보이는 것은 뺍니다. 이름으로 알 수 없는 것은 위 목록에서 빼 주세요. 검사하는 동안 새로 생긴 파일은 보내지 않습니다. 외부 주소는 검사하지 않습니다. DB가 필요하면 도커로 띄우므로 도커를 쓸 수 있는 컴퓨터가 더 정확합니다.")}</p>
        {error && <div className="error" role="alert">{error}</div>}
        <div className="dialog-actions"><button type="button" onClick={() => dismiss()} disabled={busy}>{t("취소")}</button><button className="primary" disabled={busy || !files || (Boolean(options.finders) && !form.finders.length)}>{busy ? t("시작하는 중…") : t("검사 시작")}</button></div>
      </form>}
    </section>
  </div>, document.body);
}
