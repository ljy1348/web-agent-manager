import React, { createContext, useContext, useState } from "react";
import { approvalActions, approvalContent, interactiveQuestionPayload, outsideRequest, planReviewPayload } from "../lib/approvals";
import { isWriteInOption } from "../../shared/prompt-input";
import { MessageBody } from "../lib/attachments";
import type { Json } from "../types";
import { formatDate, serverLabel, t } from "../lib/i18n";

// 관리자가 아니면 권한 요청을 보기만 한다.
export const CanAnswerApprovals = createContext(true);
const VIEW_ONLY_NOTE = <p className="approval-note">{t("관리자만 답할 수 있습니다.")}</p>;

// 요청에 든 값 하나를 보여준다. 칸보다 길면 뒤가 더 있다는 것을 알리고 펼칠 수 있게 한다.
function ApprovalField({ name, value }: { name: string; value: string }): React.ReactElement {
  const [open, setOpen] = useState(false);
  const lines = value.split("\n").length;
  const long = lines > 5 || value.length > 200;
  return <>
    {name && <span className="approval-field">{name}</span>}
    <pre className={open ? "open" : ""}>{value}</pre>
    {long && <button type="button" className="approval-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? t("접기") : lines > 5 ? t("전체 펼치기 ({count}줄)", { count: lines }) : t("전체 펼치기 ({count}자)", { count: value.length })}</button>}
  </>;
}

// 언제까지 기다리는지 알린다. 시간을 두지 않는 요청과 옛 버전의 컴퓨터가 준 요청에는 없다(#432).
function WaitNote({ until }: { until?: string }): React.ReactElement | null {
  if (!until) return null;
  const day = new Date(until).toDateString() === new Date().toDateString() ? {} : { month: "short", day: "numeric" } as const;
  return <p className="approval-note">{t("{time}까지 답이 없으면 실행하지 않습니다.", { time: formatDate(new Date(until), { ...day, hour: "numeric", minute: "2-digit" }) })}</p>;
}

// 제때 답하지 못한 요청에서 무엇을 물었는지 보여주고, 채팅이 다시 묻게 한다(#432). 여기서 옛 요청을 허용할 수는 없다.
function ExpiredApproval({ item, decide }: { item: Json; decide: (id: string, decision: string) => Promise<void> }): React.ReactElement {
  const canAnswer = useContext(CanAnswerApprovals);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const plan = planReviewPayload(item);
  const questions = plan ? undefined : interactiveQuestionPayload(item)?.questions;
  const content = approvalContent(item);
  const fields = plan ? [{ name: serverLabel(plan.title), value: plan.plan }, ...plan.extra ?? []]
    : questions?.map(({ header, question, options }) => ({ name: header ?? "", value: [question, ...options.map((option) => `- ${serverLabel(option.label)}`)].join("\n") })) ?? content.fields;
  const act = (decision: "askAgain" | "dismiss"): void => {
    setError(""); setSubmitting(true);
    void decide(item.id, decision).catch((caught: any) => setError(caught?.message || t("처리하지 못했습니다."))).finally(() => setSubmitting(false));
  };
  return <article className="approval">
    <b>{item.provider} · {questions ? t("질문") : content.title || t("권한 요청")}</b>
    {fields.map(({ name, value }, index) => <ApprovalField key={index} name={name} value={value} />)}
    <p className="approval-note warning">{t("답을 기다리는 시간이 지나 실행하지 않았습니다. 거부한 것은 아닙니다.")}</p>
    {item.late_state === "waiting" && <p className="approval-note">{t("채팅이 하던 일을 마치면 다시 묻습니다.")}</p>}
    {item.late_state === "failed" && <p className="approval-note">{t("다시 물어 달라고 보냈지만 전달됐는지 확인하지 못했습니다. 대화를 확인하고 필요하면 직접 적어 주세요.")}</p>}
    {error && <p className="approval-error">{error}</p>}
    {canAnswer ? <div className="approval-question-buttons">
      {item.late_state === "open" && <button type="button" className="primary" disabled={submitting} title={t("AI가 이어서 일하며 아직 필요한지 보고 새로 묻습니다")} onClick={() => act("askAgain")}>{t("다시 묻기")}</button>}
      <button type="button" disabled={submitting} title={t("목록에서만 지웁니다")} onClick={() => act("dismiss")}>{t("닫기")}</button>
    </div> : VIEW_ONLY_NOTE}
  </article>;
}

// 기다리는 요청은 답할 수 있는 카드로, 시간이 지난 요청은 다시 묻는 카드로 보여준다.
export function ApprovalCard(props: { item: Json; decide: (id: string, decision: string, answer?: string) => Promise<void> }): React.ReactElement {
  return props.item.status === "expired" ? <ExpiredApproval {...props} /> : <OpenApproval {...props} />;
}

// 답을 기다리는 승인 요청 하나를 표시한다.
// 1) ExitPlanMode 등 계획 검토 요청은 마크다운 렌더링 + 승인/수정 피드백 반려 전용 카드로 보여준다.
// 2) Claude AskUserQuestion · Codex requestUserInput · Antigravity 터미널 번호 질문은
//    단일·다중 선택, 옵션 설명, 직접 입력을 지원하는 인터랙티브 질문 카드로 보여준다.
// 3) 일반 권한 요청은 기존 버튼 + 닫기(미해결 시 안전 거부)로 처리한다.
function OpenApproval({ item, decide }: { item: Json; decide: (id: string, decision: string, answer?: string) => Promise<void> }): React.ReactElement {
  const canAnswer = useContext(CanAnswerApprovals);
  const planReview = planReviewPayload(item);
  const questionSpec = planReview ? null : interactiveQuestionPayload(item);
  const [selections, setSelections] = useState<Record<number, string[]>>({});
  const [perQuestionText, setPerQuestionText] = useState<Record<number, string>>({});
  const [customText, setCustomText] = useState("");
  const [planFeedback, setPlanFeedback] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const dismiss = (): void => {
    setError("");
    void decide(item.id, "dismiss").catch((caught: any) => setError(caught?.message || t("닫지 못했습니다.")));
  };

  if (planReview) {
    const act = (decision: "accept" | "decline" | "cancel", feedback?: string): void => {
      setError("");
      setSubmitting(true);
      void decide(item.id, decision, feedback)
        .catch((caught: any) => setError(caught?.message || t("계획 결정을 전달하지 못했습니다.")))
        .finally(() => setSubmitting(false));
    };
    return <article className="approval approval-plan">
      <div className="approval-plan-head">
        <b>{item.provider} · {serverLabel(planReview.title)}</b>
        <span className="approval-plan-pill">Plan</span>
      </div>
      <div className="approval-plan-body">
        <MessageBody content={planReview.plan} />
      </div>
      {planReview.extra?.map(({ name, value }) => <ApprovalField key={name} name={t("함께 승인되는 값 · {name}", { name })} value={value} />)}
      <WaitNote until={item.expires_at} />
      {canAnswer ? <><textarea
        className="approval-plan-feedback"
        rows={2}
        value={planFeedback}
        onChange={(event) => setPlanFeedback(event.target.value)}
        placeholder={t("수정할 부분이 있으면 입력하고 '수정 요청'을 누르세요 (선택)")}
      />
      {error && <p className="approval-error">{error}</p>}
      <div className="approval-question-buttons">
        <button type="button" className="primary" disabled={submitting} onClick={() => act("accept")}>{t("계획 승인 · 실행")}</button>
        <button type="button" disabled={submitting} onClick={() => act("decline", planFeedback.trim() || t("계획을 수정해서 다시 제안해주세요."))}>{t("수정 요청")}</button>
        <button type="button" className="danger" disabled={submitting} onClick={() => act("cancel", planFeedback.trim() || undefined)}>{t("취소")}</button>
        <button type="button" disabled={submitting} onClick={dismiss} title={t("목록에서 정리합니다. AI가 아직 기다리는 중이면 거부로 전달합니다")}>{t("닫기")}</button>
      </div></> : VIEW_ONLY_NOTE}
    </article>;
  }

  if (questionSpec) {
    const { mode, questions } = questionSpec;
    const toggleOption = (questionIndex: number, value: string, multiSelect?: boolean): void => {
      setSelections((current) => {
        const prev = current[questionIndex] ?? [];
        if (multiSelect) {
          const next = prev.includes(value) ? prev.filter((v) => v !== value) : [...prev, value];
          return { ...current, [questionIndex]: next };
        }
        return { ...current, [questionIndex]: [value] };
      });
    };

    const questionAnswered = (index: number): boolean => {
      const picked = selections[index] ?? [];
      const typed = (perQuestionText[index] ?? "").trim();
      return picked.length > 0 || typed.length > 0;
    };

    const allAnswered = questions.every((_, index) => questionAnswered(index));
    const canSubmit = allAnswered || customText.trim().length > 0;

    const submit = (): void => {
      setError("");
      setSubmitting(true);
      if (mode === "codex_user_input") {
        const answers: Record<string, string[]> = {};
        questions.forEach((question, index) => {
          const key = question.id || `q_${index}`;
          const picked = [...(selections[index] ?? [])];
          const extra = (perQuestionText[index] ?? "").trim();
          if (extra) picked.push(extra);
          if (!picked.length && customText.trim()) picked.push(customText.trim());
          answers[key] = picked;
        });
        void decide(item.id, "accept", JSON.stringify({ answers }))
          .catch((caught: any) => setError(caught?.message || t("답변을 보내지 못했습니다.")))
          .finally(() => setSubmitting(false));
        return;
      }

      if (mode === "terminal_menu") {
        const q = questions[0];
        const chosenIndex = (selections[0] ?? [])[0];
        const otherOpt = q.options.find((opt) => isWriteInOption(opt.label));
        const typed = customText.trim();
        // 글로만 답하는 질문
        if (!q.options.length) {
          void decide(item.id, "accept", JSON.stringify({ customText: typed }))
            .catch((caught: any) => setError(caught?.message || t("답변을 보내지 못했습니다.")))
            .finally(() => setSubmitting(false));
          return;
        }
        if (q.multiSelect) {
          const selectedIndexes = (selections[0] ?? []).filter((index) => index !== otherOpt?.index);
          if (!selectedIndexes.length && !typed) {
            setSubmitting(false);
            setError(t("선택지를 고르거나 직접 입력해 주세요."));
            return;
          }
          void decide(item.id, "accept", JSON.stringify({ selectedIndexes, ...(typed ? { customText: typed } : {}) }))
            .catch((caught: any) => setError(caught?.message || t("선택을 전달하지 못했습니다.")))
            .finally(() => setSubmitting(false));
          return;
        }
        const selectedIndex = chosenIndex || (typed && otherOpt?.index ? otherOpt.index : undefined);
        if (!selectedIndex) {
          setSubmitting(false);
          setError(t("선택지를 골라주세요."));
          return;
        }
        const isOtherSelected = Boolean(otherOpt && selectedIndex === otherOpt.index);
        void decide(item.id, "accept", JSON.stringify({ selectedIndex, ...(isOtherSelected && typed ? { customText: typed } : {}) }))
          .catch((caught: any) => setError(caught?.message || t("선택을 전달하지 못했습니다.")))
          .finally(() => setSubmitting(false));
        return;
      }

      const lines = questions.map((question, index) => {
        const picked = selections[index] ?? [];
        if (!picked.length) return null;
        return `${question.question}\n→ ${picked.join(", ")}`;
      }).filter(Boolean);
      if (customText.trim()) lines.push(t("추가 의견: {text}", { text: customText.trim() }));
      void decide(item.id, "decline", lines.join("\n\n"))
        .catch((caught: any) => setError(caught?.message || t("답변을 보내지 못했습니다.")))
        .finally(() => setSubmitting(false));
    };

    return <article className="approval approval-question">
      <b>{item.provider} · {questions.length > 1 ? t("질문 ({count}개)", { count: questions.length }) : t("질문")}</b>
      {questions.map((question, index) => {
        const picked = selections[index] ?? [];
        return <div className="approval-question-block" key={question.id ?? index}>
          <p className="approval-question-text">
            {question.header ? `[${question.header}] ` : ""}{question.question}
            {question.multiSelect && <span className="approval-multiselect-hint"> {t("(복수 선택 가능)")}</span>}
          </p>
          {question.options.length > 0 && <div className="approval-question-options">
            {question.options.map((option) => {
              const optionValue = mode === "terminal_menu" ? (option.index || option.label) : option.label;
              const selected = picked.includes(optionValue);
              return <button
                type="button"
                key={optionValue}
                className={`approval-option-card${selected ? " primary selected" : ""}`}
                disabled={!canAnswer}
                onClick={() => toggleOption(index, optionValue, question.multiSelect)}
              >
                <span className="approval-option-title">
                  {question.multiSelect && <span className="approval-option-check" aria-hidden="true">{selected ? "✓" : ""}</span>}
                  {mode === "terminal_menu" && option.index ? `${option.index}. ` : ""}{serverLabel(option.label)}
                </span>
                {option.description && <span className="approval-option-desc">{serverLabel(option.description)}</span>}
              </button>;
            })}
          </div>}
          {canAnswer && (mode === "codex_user_input" && (question.options.length === 0 || question.isOther)) && <input
            type={question.isSecret ? "password" : "text"}
            value={perQuestionText[index] ?? ""}
            onChange={(event) => setPerQuestionText((current) => ({ ...current, [index]: event.target.value }))}
            placeholder={question.isSecret ? t("민감한 값 입력") : t("직접 입력")}
          />}
        </div>;
      })}
      <WaitNote until={item.expires_at} />
      {canAnswer ? <>{mode !== "codex_user_input" && <input
        value={customText}
        onChange={(event) => setCustomText(event.target.value)}
        placeholder={mode === "terminal_menu" && !questions[0].options.length ? t("답변 입력") : mode === "terminal_menu" ? t("직접 입력(Other 선택 시 전달할 텍스트, 선택 사항)") : t("직접 입력(선택지에 없는 답변이나 추가 의견 — 그냥 넘어가려면 '스킵'처럼 적어서 보내면 된다)")}
      />}
      {error && <p className="approval-error">{error}</p>}
      <div className="approval-question-buttons">
        <button type="button" className="primary" onClick={submit} disabled={!canSubmit || submitting}>{submitting ? t("전송 중…") : t("답변 전송")}</button>
        <button type="button" disabled={submitting} onClick={dismiss} title={t("목록에서 정리합니다. AI가 아직 기다리는 중이면 취소로 전달합니다")}>{t("닫기")}</button>
      </div></> : VIEW_ONLY_NOTE}
    </article>;
  }

  const content = approvalContent(item);
  const outside = outsideRequest(item);
  return <article className="approval">
    <b>{item.provider}{content.title ? ` · ${content.title}` : ""}</b>
    {content.fields.map(({ name, value }, index) => <ApprovalField key={index} name={name} value={value} />)}
    {canAnswer && content.session.length > 0 && approvalActions(item).some((action) => action.decision === "acceptForSession") && <p className="approval-note">{t("세션 허용을 누르면 이 채팅에서 {permissions}", { permissions: content.session.join(" · ") })}</p>}
    {canAnswer && !!outside?.folders.length && <p className="approval-note">{t("계속 허용하면 이 채팅에서 묻지 않습니다: {folders}", { folders: outside.folders.join(", ") })}</p>}
    {canAnswer && outside && <p className="approval-note">{t("모든 폴더를 허용하면 이 채팅은 다른 폴더의 파일도 묻지 않고 읽고 고칩니다. 상세 정보에서 끌 수 있습니다.")}</p>}
    {canAnswer && outside?.worktree && <p className="approval-note">{t("옮기면 답변이 끝난 뒤 이 폴더에서 이어집니다: {folder}", { folder: outside.worktree })}</p>}
    {content.incomplete && <p className="approval-note warning">{t("요청 전체를 읽지 못했습니다. 허용하려면 터미널에서 내용을 확인하고 직접 답해 주세요.")}</p>}
    <WaitNote until={item.expires_at} />
    {error && <p className="approval-error">{error}</p>}
    {canAnswer ? <div>
      {approvalActions(item).map((action) => <button key={action.decision} className={action.className} onClick={() => { setError(""); void decide(item.id, action.decision).catch((caught: any) => setError(caught?.message || t("처리하지 못했습니다."))); }}>{action.label}</button>)}
      <button type="button" onClick={dismiss} title={t("목록에서 정리합니다. AI가 아직 기다리는 중이면 취소로 전달합니다")}>{t("닫기")}</button>
    </div> : VIEW_ONLY_NOTE}
  </article>;
}
