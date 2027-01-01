import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { createClientUuid } from "../lib/client-uuid";
import { checkContinuePlaces, isOutdated, type ContinueComputer, type ContinuePlace, type ContinuePlan } from "../lib/continue-chat";
import { useDialogHistory } from "../lib/dialog-history";
import { t } from "../lib/i18n";

export interface ContinueTarget {
  key: string;
  provider: string;
  accountId: number | null;
  label: string;
}

const HERE = "here";
const placeKey = (id: string | null): string => (id === null ? "main" : `node:${id}`);

// 지난 대화를 이어받을 컴퓨터·계정·공급자와 이어서 할 일을 고르는 창(#127, #406). targets는 지금 컴퓨터의 계정이고, computers는 지금 컴퓨터를 뺀 나머지다.
export function ContinueChatDialog({ source, targets, computers, onClose, onContinue }: {
  source: { nodeId: string | null; computer: string; chatId: number; provider: string };
  targets: ContinueTarget[];
  computers: ContinueComputer[];
  onClose: () => void;
  onContinue: (target: ContinueTarget, instruction: string, place: ContinuePlace | undefined, idempotencyKey: string) => Promise<unknown>;
}): React.ReactElement {
  const [where, setWhere] = useState(HERE);
  const [plans, setPlans] = useState<Record<string, ContinuePlan>>({});
  const [unsent, setUnsent] = useState(false);
  const [targetKey, setTargetKey] = useState(targets[0]?.key ?? "");
  const [projectId, setProjectId] = useState<number | null>(null);
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dismiss = useDialogHistory(true, onClose, "chat-continue");
  const mountedRef = useRef(true);
  const requestKeyRef = useRef<{ signature: string; key: string } | null>(null);
  const computersRef = useRef(computers);
  computersRef.current = computers;
  const hasLocalTargetsRef = useRef(targets.length > 0);
  hasLocalTargetsRef.current = targets.length > 0;
  const computerKey = computers.map((item) => `${placeKey(item.id)}:${item.access ?? ""}`).join(",");
  const plan = plans[where];
  const computer = computers.find((item) => placeKey(item.id) === where);
  // 다른 컴퓨터에서는 하던 AI가 먼저 골라지게 한다. 지금 컴퓨터에서는 다른 계정이 먼저다.
  const choices: ContinueTarget[] = where === HERE ? targets : [...plan?.targets ?? []].sort((left, right) => Number(right.provider === source.provider) - Number(left.provider === source.provider));
  const target = choices.find((item) => item.key === targetKey) ?? choices[0];
  const project = plan?.projects.find((item) => item.id === projectId) ?? plan?.projects[0];

  // 언마운트된 뒤에 뒤늦게 끝난 요청이 새 화면의 history.back()이나 상태를 건드리지 않게 막는다.
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // 고르기 전에 컴퓨터마다 이어갈 수 있는지 확인해 이유를 보여준다. 컴퓨터 목록이 늦게 도착해도 다시 확인한다.
  useEffect(() => {
    const list = computersRef.current;
    if (!list.length) return;
    let active = true;
    const validKeys = new Set(list.map((item) => placeKey(item.id)));
    setPlans((current) => Object.fromEntries(Object.entries(current).filter(([key]) => validKeys.has(key))));
    void checkContinuePlaces(
      { nodeId: source.nodeId, chatId: source.chatId },
      list,
      (id, found) => {
        if (!active) return;
        const key = placeKey(id);
        setPlans((current) => ({ ...current, [key]: found }));
        if (!hasLocalTargetsRef.current && !found.problem) setWhere((current) => (current === HERE ? key : current));
      },
      (left) => { if (active) setUnsent(left); },
    );
    return () => { active = false; };
  }, [source.nodeId, source.chatId, computerKey]);

  // 새 채팅을 만든 뒤 창을 닫는다. 답이 끊겨 다시 눌러도 같은 입력이면 같은 Idempotency-Key를 재사용한다.
  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    // 고른 컴퓨터가 그 사이 목록에서 빠지면 지금 컴퓨터에 만들지 않고 다시 고르게 한다.
    if (!target || (where !== HERE && !(computer && project))) return;
    const signature = JSON.stringify([source.nodeId, source.chatId, where, project?.id ?? null, target.key, instruction]);
    if (requestKeyRef.current?.signature !== signature) requestKeyRef.current = { signature, key: createClientUuid() };
    setBusy(true);
    setError("");
    try {
      await onContinue(target, instruction, computer && project ? { computer, projectId: project.id } : undefined, requestKeyRef.current.key);
      if (mountedRef.current) dismiss();
    } catch (caught) {
      if (!mountedRef.current) return;
      setError(isOutdated(caught)
        ? t("이 컴퓨터의 WAM이 이어하기를 지원하지 않습니다. 새 버전으로 업데이트해주세요.")
        : caught instanceof Error ? caught.message : t("이어받지 못했습니다."));
      setBusy(false);
    }
  }

  return createPortal(<div className="modal-backdrop" role="presentation">
    <section className="repository-project-dialog" role="dialog" aria-modal="true" aria-labelledby="continue-chat-title">
      <header><h2 id="continue-chat-title">{t("채팅 이어하기")}</h2><button type="button" className="icon-button" aria-label={t("닫기")} disabled={busy} onClick={() => dismiss()}><X size={18} aria-hidden="true" /></button></header>
      <form className="project-form" onSubmit={(event) => void submit(event)}>
        {computers.length > 0 && <label>{t("이어서 할 컴퓨터")}<select value={where} disabled={busy} onChange={(event) => { setWhere(event.target.value); setTargetKey(""); setProjectId(null); setError(""); }}>
          <option value={HERE} disabled={!targets.length}>{targets.length ? t("{computer} (지금 컴퓨터)", { computer: source.computer }) : `${t("{computer} (지금 컴퓨터)", { computer: source.computer })} — ${t("켜 둔 AI 없음")}`}</option>
          {computers.map((item) => {
            const found = plans[placeKey(item.id)];
            const reason = found ? found.problem : t("확인 중…");
            return <option key={placeKey(item.id)} value={placeKey(item.id)} disabled={Boolean(reason)}>{reason ? `${item.name} — ${reason}` : item.name}</option>;
          })}
        </select></label>}
        {computer && plan && plan.projects.length > 1 && <label>{t("이어서 할 프로젝트")}<select value={project?.id} disabled={busy} onChange={(event) => setProjectId(Number(event.target.value))}>{plan.projects.map((item) => <option key={item.id} value={item.id}>{`${item.name} · ${item.path}`}</option>)}</select></label>}
        <label>{t("이어서 할 계정")}<select value={target?.key ?? ""} disabled={busy} onChange={(event) => setTargetKey(event.target.value)}>{choices.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}</select></label>
        <label>{t("이어서 할 일 (선택)")}<textarea rows={3} maxLength={20_000} value={instruction} onChange={(event) => setInstruction(event.target.value)} placeholder={t("비워 두면 어디까지 했는지 정리하고 기다립니다")} /></label>
        {computer && project ? <>
          <p className="muted">{t("{computer}의 {project}에 새 채팅을 열고 지난 질문과 답변을 넘깁니다. 이 채팅은 그대로 남습니다.", { computer: computer.name, project: project.name })}</p>
          <p className={`project-form-note${unsent ? " assignment-warning" : ""}`}>{unsent
            ? t("커밋하지 않은 변경이나 올리지 않은 커밋이 있습니다. 이것과 첨부 파일은 넘어가지 않으니 먼저 커밋하고 올려 주세요.")
            : t("커밋하고 올린 코드만 이어집니다. 첨부 파일은 넘어가지 않습니다.")}</p>
        </> : <p className="muted">{t("같은 폴더에 새 채팅을 열고 지난 질문과 답변을 넘깁니다. 이 채팅은 그대로 남습니다.")}</p>}
        {error && <div className="error">{error}</div>}
        <div className="dialog-actions"><button type="button" onClick={() => dismiss()} disabled={busy}>{t("취소")}</button><button className="primary" disabled={busy || !target}>{busy ? t("여는 중…") : t("이어하기")}</button></div>
      </form>
    </section>
  </div>, document.body);
}
