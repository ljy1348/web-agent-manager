import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Paperclip, X } from "lucide-react";
import { api, uploadFile } from "../../api";
import { DOCKER_LABELS, type DockerState } from "../../../shared/work-routing";
import { useDialogHistory } from "../../lib/dialog-history";
import type { Json } from "../../types";
import { joinDraft, splitDraft } from "../../lib/draft-attachments";
import { AttachmentCards } from "../../components/AttachmentCards";
import { t, tLabel } from "../../lib/i18n";

const DURATIONS = [[60, t("1시간")], [90, t("1시간 30분")], [120, t("2시간")], [180, t("3시간")], [240, t("4시간")], [360, t("6시간")], [480, t("8시간")], [1_440, t("1일")], [4_320, t("3일")], [10_080, t("7일")]] as const;

// 컴퓨터 이름 뒤에 연결과 도커 상태를 붙인다. 옛 버전 컴퓨터는 도커 상태를 알 수 없어 적지 않는다(#214).
export const placeLabel = (item: Json, docker: boolean): string => `${item.name}${item.online ? item.outdated ? ` ${t("(앱 업데이트 필요)")}` : "" : ` ${t("(연결 안 됨)")}`}${docker && item.docker ? ` · ${tLabel(DOCKER_LABELS[item.docker as DockerState])}` : ""}`;

// 과제 내용, 제한시간, 확인할 곳을 정하는 창(#211). 종류를 고르면 확인 항목과 제출물을 채운다.
export function AssignmentDialog({ chatId, projectId, providers, onClose, onStarted }: { chatId: number; projectId: number; providers: Json[]; onClose: () => void; onStarted: (assignment: Json) => void }): React.ReactElement {
  const [options, setOptions] = useState<Json | null>(null);
  const [form, setForm] = useState({ task: "", minutes: "180", deadline: "", type: "backend", checks: "", deliverables: [] as string[], aiPolicy: "", places: [""], wrapUpMinutes: "", judgeProvider: "", reviewPlan: false, docker: false, saveDefaults: false });
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const dismiss = useDialogHistory(true, onClose, "assignment");
  const change = (values: Partial<typeof form>): void => setForm((current) => ({ ...current, ...values }));
  const fill = (type: Json): Partial<typeof form> => ({ type: type.id, checks: type.checks.map(tLabel).join("\n"), deliverables: type.deliverables, docker: type.docker === true });
  useEffect(() => {
    let current = true;
    api(`/chats/${chatId}/assignment/options`).then((data) => { if (!current) return; setOptions(data);
      // 이 컴퓨터에서 도커를 쓸 수 없으면 쓸 수 있는 컴퓨터를 먼저 골라 둔다.
      const other = data.localDocker === "ready" ? null : data.computers.find((item: Json) => item.docker === "ready");
      change({ ...fill(data.types[0]), ...(data.types[0].docker && other ? { places: [other.id] } : {}) });
    }).catch((caught) => { if (current) setError(caught instanceof Error ? caught.message : t("설정을 불러오지 못했습니다.")); });
    return () => { current = false; };
  }, [chatId]);

  const toggle = (values: string[], value: string, on: boolean): string[] => on ? [...values, value] : values.filter((item) => item !== value);
  // 고른 파일을 채팅 첨부로 올리고 과제 내용 끝에 표시한다.
  async function attach(files: File[]): Promise<void> {
    setError("");
    try {
      for (const file of files) {
        setBusy(t("{name} 올리는 중…", { name: file.name }));
        const body = new FormData(); body.append("file", file, file.name);
        const path = (await uploadFile(`/chats/${chatId}/attachments`, body)).uploads?.[0]?.path;
        if (path) setForm((current) => ({ ...current, task: joinDraft({ body: current.task.trim() ? current.task : "", attachments: [path] }) }));
      }
    } catch (caught) { setError(caught instanceof Error ? caught.message : t("첨부하지 못했습니다.")); } finally { setBusy(""); }
  }
  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!form.places.length) { setError(t("확인할 컴퓨터를 하나 이상 골라주세요.")); return; }
    setBusy(t("시작하는 중…")); setError("");
    const { deadline, minutes, checks, judgeProvider, wrapUpMinutes, ...rest } = form;
    try {
      const { assignment } = await api(`/chats/${chatId}/assignment`, { method: "POST", body: JSON.stringify({
        ...rest, checks: checks.split("\n").map((item) => item.trim()).filter(Boolean), ...(minutes ? { minutes: Number(minutes) } : { deadline: new Date(deadline).toISOString() }),
        ...(judgeProvider ? { judgeProvider } : {}), ...(wrapUpMinutes ? { wrapUpMinutes: Number(wrapUpMinutes) } : {}),
      }) });
      onStarted(assignment); dismiss();
    } catch (caught) { setError(caught instanceof Error ? caught.message : t("시작하지 못했습니다.")); setBusy(""); }
  }
  const task = splitDraft(form.task);
  const banned = form.aiPolicy === "banned";
  const places: Json[] = options ? [{ id: "", name: t("이 컴퓨터"), online: true, docker: options.localDocker }, ...options.computers] : [];
  const noDocker = form.docker && form.places.length > 0 && places.filter((item) => form.places.includes(item.id)).every((item) => item.docker === "missing" || item.docker === "stopped");
  return createPortal(<div className="modal-backdrop" role="presentation">
    <section className="repository-project-dialog assignment-dialog" role="dialog" aria-modal="true" aria-labelledby="assignment-title">
      <header><h2 id="assignment-title">{t("과제 시작")}</h2><button type="button" className="icon-button" aria-label={t("닫기")} disabled={Boolean(busy)} onClick={() => dismiss()}><X size={18} aria-hidden="true" /></button></header>
      {!options ? <p className="muted assignment-loading" role={error ? "alert" : "status"}>{error || t("불러오는 중…")}</p> : <form className="project-form" onSubmit={(event) => void submit(event)}>
        <label>{t("과제 내용")}<textarea required={!task.attachments.length} rows={6} maxLength={60_000} value={task.body} onChange={(event) => { const body = event.target.value; setForm((current) => ({ ...current, task: joinDraft({ ...splitDraft(current.task), body }) })); }} placeholder={t("받은 과제 안내를 그대로 붙여넣으세요")} /></label>
        <input ref={input} type="file" multiple hidden onChange={(event) => { const files = [...event.target.files ?? []]; event.target.value = ""; void attach(files); }} />
        <AttachmentCards projectId={projectId} paths={task.attachments} onRemove={(path) => setForm((current) => { const parts = splitDraft(current.task); return { ...current, task: joinDraft({ ...parts, attachments: parts.attachments.filter((item) => item !== path) }) }; })} />
        <button type="button" className="assignment-attach" disabled={Boolean(busy)} onClick={() => input.current?.click()}><Paperclip size={15} aria-hidden="true" />{t("과제 파일 첨부")}</button>
        <div className="assignment-columns">
          <label>{t("제한시간")}<select value={form.minutes} onChange={(event) => change({ minutes: event.target.value })}>{DURATIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}<option value="">{t("마감 시각 정하기")}</option></select></label>
          <label>{t("종류")}<select value={form.type} onChange={(event) => change(fill(options.types.find((item: Json) => item.id === event.target.value)))}>{options.types.map((item: Json) => <option key={item.id} value={item.id}>{tLabel(item.label)}</option>)}</select></label>
        </div>
        {!form.minutes && <label>{t("마감 시각")}<input type="datetime-local" required value={form.deadline} onChange={(event) => change({ deadline: event.target.value })} /></label>}
        <label>{t("AI 사용 규칙")}<select required value={form.aiPolicy} onChange={(event) => change({ aiPolicy: event.target.value })}><option value="" disabled>{t("과제 안내를 확인하고 고르세요")}</option>{options.aiPolicies.map((item: Json) => <option key={item.id} value={item.id}>{tLabel(item.label)}</option>)}</select></label>
        {banned && <p className="project-form-note assignment-warning">{t("AI를 쓰면 안 되는 과제는 시작할 수 없습니다.")}</p>}
        {form.aiPolicy === "unknown" && <p className="project-form-note assignment-warning">{t("제출하는 곳에 AI를 써도 되는지 먼저 물어보는 것이 안전합니다.")}</p>}
        <label>{t("확인 항목 (한 줄에 하나)")}<textarea required rows={6} value={form.checks} onChange={(event) => change({ checks: event.target.value })} /></label>
        <fieldset><legend>{t("확인할 곳")}</legend>
          <label className="check-row"><input type="checkbox" checked={form.docker} onChange={(event) => change({ docker: event.target.checked })} />{t("도커로 실행하고 확인")}</label>
          {places.map((item) => <label className="check-row" key={item.id}><input type="checkbox" checked={form.places.includes(item.id)} disabled={Boolean(item.outdated)} onChange={(event) => change({ places: toggle(form.places, item.id, event.target.checked) })} />{placeLabel(item, form.docker)}</label>)}
          {noDocker && <p className="project-form-note assignment-warning">{t("고른 컴퓨터에서 지금 도커를 쓸 수 없습니다. 도커를 켜거나 다른 컴퓨터를 골라주세요.")}</p>}
          <p className="project-form-note">{t("커밋한 코드만 새 폴더에 받아 README대로 실행해 봅니다. 다른 컴퓨터를 고르면 코드를 그 컴퓨터로 직접 보냅니다.")}</p>
        </fieldset>
        <details><summary>{t("세부 설정")}</summary><div className="assignment-more">
          <fieldset><legend>{t("제출물")}</legend>{options.deliverables.map((item: Json) => <label className="check-row" key={item.id}><input type="checkbox" checked={form.deliverables.includes(item.id)} onChange={(event) => change({ deliverables: toggle(form.deliverables, item.id, event.target.checked) })} />{tLabel(item.label)}</label>)}</fieldset>
          <div className="assignment-columns">
            <label>{t("마지막 정리 시간 (분)")}<input inputMode="numeric" pattern="[0-9]*" maxLength={5} placeholder={t("자동||짧게")} value={form.wrapUpMinutes} onChange={(event) => change({ wrapUpMinutes: event.target.value.replace(/\D/g, "") })} /></label>
            <label>{t("확인할 에이전트")}<select value={form.judgeProvider} onChange={(event) => change({ judgeProvider: event.target.value })}><option value="">{t("자동 (다른 공급자 우선)")}</option>{providers.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
          </div>
          <label className="check-row"><input type="checkbox" checked={form.reviewPlan} onChange={(event) => change({ reviewPlan: event.target.checked })} />{t("계획을 내가 보고 나서 구현하기")}</label>
          <label className="check-row"><input type="checkbox" checked={form.saveDefaults} onChange={(event) => change({ saveDefaults: event.target.checked })} />{t("확인 항목, 제출물, 도커 사용을 이 종류의 기본값으로 저장")}</label>
        </div></details>
        <p className="project-form-note">{t("푸시와 제출은 하지 않습니다. 끝나면 알려드리니 직접 보고 제출하세요.")}</p>
        {error && <div className="error" role="alert">{error}</div>}
        <div className="dialog-actions"><button type="button" onClick={() => dismiss()} disabled={Boolean(busy)}>{t("취소")}</button><button className="primary" disabled={Boolean(busy) || banned}>{busy || t("시작")}</button></div>
      </form>}
    </section>
  </div>, document.body);
}
