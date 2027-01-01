import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, LoaderCircle, Pause, Play, Send } from "lucide-react";
import { api } from "../api";
import type { Json } from "../types";
import { MessageBody } from "../lib/attachments";
import { ApprovalCard } from "./ApprovalCard";
import { needsAnswer } from "../lib/approvals";
import { t, tLabel } from "../lib/i18n";

const POLL_MS = 3_000;
// 이보다 긴 의견은 접어서 보여준다. 5라운드 전문을 모두 펼치면 흐름을 따라가기 어렵다.
const COLLAPSE_LENGTH = 900;
// 맨 아래에서 이 거리 안에 있으면 새 의견이 올 때 따라 내려간다.
const FOLLOW_DISTANCE = 80;

interface DiscussionViewProps {
  chatId: number;
  discussionId: string;
  activity: (discussion: Json) => { label: string; className: string };
  approvals: Json[];
  decide: (id: string, decision: string, answer?: string) => Promise<void>;
  onBack: () => void;
}

// 한 참가자 또는 사용자의 말. 긴 글은 접어 두고 눌러서 전체를 본다.
function Speech({ className, head, content }: { className: string; head: React.ReactNode; content: string }): React.ReactElement {
  const [open, setOpen] = useState(false);
  const long = content.length > COLLAPSE_LENGTH;
  return <article className={`discussion-speech ${className}`}>
    <div className="discussion-speech-head">{head}</div>
    <div className={`discussion-speech-body${long && !open ? " collapsed" : ""}`}><MessageBody content={content} /></div>
    {long && <button type="button" className="discussion-speech-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>{open ? t("접기") : t("전체 보기")}</button>}
  </article>;
}

// 진행한 라운드를 보여준다. 쟁점이 없을 때까지 진행하는 토론은 전체 라운드 수가 의미 없어 뺀다(#99).
export function discussionRounds(discussion: Json): string {
  return discussion.until_resolved ? t("{round}라운드 · 쟁점 없을 때까지", { round: discussion.current_round }) : t("{round}/{total}라운드", { round: discussion.current_round, total: discussion.max_rounds });
}

// 토론 상태에 따라 보낸 의견이 언제 전달되는지 알려 준다.
function composerHint(discussion: Json, untilResolved: boolean): string {
  if (discussion.status !== "running") {
    const length = untilResolved ? t("쟁점이 없을 때까지||토론 길이") : t("최대 5라운드 더");
    return discussion.end_reason === "converged" ? t("더 검토할 내용을 보내면 {length} 토론합니다.", { length }) : t("의견 없이도 이어갈 수 있습니다. {length} 토론합니다.", { length });
  }
  if (discussion.paused) return t("멈춰 있습니다. 보내면 이 의견을 전달하고 이어갑니다.");
  return t("이번 라운드가 끝나면 모두에게 전달합니다.");
}

// 토론 한 건의 주제·라운드별 의견·사용자 의견을 대화처럼 이어 보여주고, 사용자가 의견을 보내거나 멈출 수 있게 한다(#99).
export function DiscussionView({ chatId, discussionId, activity, approvals, decide, onBack }: DiscussionViewProps): React.ReactElement {
  const base = `/chats/${chatId}/subagents/discussions/${encodeURIComponent(discussionId)}`;
  const [discussion, setDiscussion] = useState<Json | null>(null);
  const [draft, setDraft] = useState("");
  // 끝난 토론을 이어갈 때 쓸 선택. 진행 중에는 서버에 저장된 값을 그대로 보여준다.
  const [resumeUntilResolved, setResumeUntilResolved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const body = useRef<HTMLDivElement>(null);
  const following = useRef(true);

  useEffect(() => {
    let active = true;
    const poll = (): void => {
      void api(base).then((data) => {
        if (!active) return;
        setDiscussion(data.discussion);
        setError("");
      }).catch((caught) => { if (active) setError(caught instanceof Error ? caught.message : t("토론을 불러오지 못했습니다.")); });
    };
    poll();
    const timer = window.setInterval(poll, POLL_MS);
    return () => { active = false; window.clearInterval(timer); };
  }, [base]);

  // 새 의견이 와도 위쪽을 읽는 중이면 자리를 옮기지 않는다.
  const spokenCount = discussion ? (discussion.turns as Json[]).filter((turn) => turn.status !== "pending").length + (discussion.messages as Json[]).length : 0;
  useLayoutEffect(() => {
    if (body.current && following.current) body.current.scrollTop = body.current.scrollHeight;
  }, [spokenCount, discussion?.current_round, discussion?.status]);

  // 요청을 보내고 돌려받은 최신 토론으로 화면을 바꾼다. 실패하면 false를 돌려줘 입력한 글을 지키게 한다.
  async function post(path: string, payload: Json): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    try {
      const data = await api(`${base}/${path}`, { method: "POST", body: JSON.stringify(payload) });
      setDiscussion(data.discussion);
      setError("");
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("요청을 처리하지 못했습니다."));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function send(): Promise<void> {
    const message = draft.trim();
    if (!message && !canContinueEmpty) return;
    following.current = true;
    if (await post("continue", { ...(message ? { message } : {}), ...(running ? {} : { untilResolved: resumeUntilResolved }) })) setDraft("");
  }

  // 선택을 바꾸면 바로 보여주고, 서버가 거부하면 되돌린다. 끝난 토론에서는 이어갈 때 함께 보낸다.
  async function changeUntilResolved(checked: boolean): Promise<void> {
    if (!running) return setResumeUntilResolved(checked);
    setDiscussion((current) => current && { ...current, until_resolved: checked ? 1 : 0 });
    if (!await post("continue", { untilResolved: checked })) setDiscussion((current) => current && { ...current, until_resolved: checked ? 0 : 1 });
  }

  const state = discussion ? activity(discussion) : null;
  const participants = (discussion?.participants ?? []) as Json[];
  const turns = (discussion?.turns ?? []) as Json[];
  const messages = (discussion?.messages ?? []) as Json[];
  const rounds = [...new Set(turns.map((turn) => Number(turn.round)))];
  const waiting = messages.filter((message) => message.round == null);
  const running = discussion?.status === "running";
  const untilResolved = running ? Boolean(discussion?.until_resolved) : resumeUntilResolved;
  // 쟁점이 남은 채 끝난 토론은 의견을 쓰지 않아도 이어갈 수 있다. 합의한 토론은 새로 검토할 내용이 있어야 한다.
  const canContinueEmpty = Boolean(discussion?.can_send) && !running && discussion?.end_reason !== "converged";

  // 사용자와 사회자(원래 채팅의 AI) 의견을 참가자 의견과 같은 흐름 안에 보여준다.
  const renderMessage = (message: Json, note: string): React.ReactElement => <Speech key={`message-${message.id}`} className={message.author === "agent" ? "moderator" : "user"} content={message.content} head={<><strong>{message.author === "agent" ? t("사회자 AI") : t("나")}</strong><span>{note}</span></>} />;

  return <div className="subagent-detail discussion-view">
    <div className="subagent-detail-bar">
      <button type="button" onClick={onBack}><ArrowLeft size={15} aria-hidden="true" />{t("목록||뒤로")}</button>
      <div className="subagent-detail-title">
        <strong>{t("토론")}{discussion ? ` · ${discussionRounds(discussion)}` : ""}</strong>
        <span>{participants.map((item) => `${item.name} ${item.provider}`).join(" · ")}</span>
      </div>
      <div className="subagent-detail-actions">
        {state && <span className={`activity-chip ${state.className}`}>{state.label}</span>}
        {running && <button type="button" disabled={busy} title={discussion.paused ? t("다음 라운드를 이어갑니다") : t("이번 라운드가 끝나면 멈춥니다")} onClick={() => void post("pause", { paused: !discussion.paused })}>
          {discussion.paused ? <Play size={14} aria-hidden="true" /> : <Pause size={14} aria-hidden="true" />}{discussion.paused ? t("이어가기") : t("멈추기")}
        </button>}
      </div>
    </div>
    {error && <div className="subagent-error" role="alert">{error}</div>}
    <div className="subagent-detail-body discussion-body" ref={body} aria-live="polite" onScroll={(event) => {
      const element = event.currentTarget;
      following.current = element.scrollHeight - element.scrollTop - element.clientHeight < FOLLOW_DISTANCE;
    }}>
      {!discussion && !error && <div className="subagent-empty"><LoaderCircle className="spin" size={18} aria-hidden="true" />{t("토론 불러오는 중")}</div>}
      {discussion && <Speech className="topic" head={<strong>{t("주제")}</strong>} content={discussion.topic} />}
      {rounds.map((round) => <React.Fragment key={round}>
        <div className="discussion-round"><span>{round === 1 ? t("{round}라운드 · 독립 의견", { round }) : t("{round}라운드 · 검토와 반박", { round })}</span></div>
        {messages.filter((message) => message.round === round).map((message) => renderMessage(message, t("모두에게 전달됨")))}
        {turns.filter((turn) => Number(turn.round) === round).map((turn) => {
          const participant = participants.find((item) => item.seat === turn.seat);
          const head = <><strong>{turn.name}</strong><span className={`provider ${participant?.provider}`}>{participant?.provider}</span>
            {participant?.model && <span className="discussion-model">{participant.model}</span>}
            {turn.open_issues != null && <span className="subagent-tag">{t("남은 쟁점 {count}", { count: turn.open_issues })}</span>}</>;
          if (turn.status === "done") return <Speech key={`${round}-${turn.seat}`} className={`seat-${turn.seat % 6}`} head={head} content={turn.content || ""} />;
          // 권한 요청에 막힌 참가자를 '작성 중'으로만 보여주면 이유를 모른 채 기다리게 된다.
          const asking = approvals.filter((item) => needsAnswer(item) && participant?.chat_id && Number(item.chat_id) === Number(participant.chat_id));
          return <article key={`${round}-${turn.seat}`} className={`discussion-speech seat-${turn.seat % 6}`}>
            <div className="discussion-speech-head">{head}</div>
            {turn.status === "pending" && asking.length > 0 ? asking.map((item) => <ApprovalCard key={item.id} item={item} decide={decide} />) : turn.status === "pending" && running
              ? <div className="discussion-writing"><LoaderCircle className="spin" size={14} aria-hidden="true" />{t("작성 중")}</div>
              : <div className="subagent-item-error">{turn.error || t("답하기 전에 중단됐습니다.")}</div>}
          </article>;
        })}
      </React.Fragment>)}
      {waiting.map((message) => renderMessage(message, running ? t("다음 라운드에 전달") : t("전달되지 않음")))}
      {discussion && !running && <div className="discussion-round end"><span>{discussion.end_reason_label ? tLabel(discussion.end_reason_label) : state?.label}{discussion.end_reason === "max_rounds" && discussion.open_issues > 0 ? ` · ${t("쟁점 {count}개 남음", { count: discussion.open_issues })}` : ""}</span></div>}
    </div>
    {discussion && (discussion.can_send
      ? <form className="discussion-composer" onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <textarea aria-label={t("토론에 보낼 의견")} rows={2} value={draft} placeholder={t("토론에 의견 보내기")} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => {
          // 채팅 입력창과 같은 단축키. 한글 조합 중에는 마지막 글자가 빠지지 않게 보내지 않는다.
          if (event.key !== "Enter" || !(event.ctrlKey || event.altKey || event.metaKey) || event.nativeEvent.isComposing) return;
          event.preventDefault();
          void send();
        }} />
        <button type="submit" className="primary" disabled={busy || (!draft.trim() && !canContinueEmpty)}>{canContinueEmpty && !draft.trim() ? <><Play size={15} aria-hidden="true" />{t("이어하기")}</> : <><Send size={15} aria-hidden="true" />{t("보내기")}</>}</button>
        <label className="discussion-until">
          <input type="checkbox" checked={untilResolved} disabled={busy} onChange={(event) => void changeUntilResolved(event.target.checked)} />{t("쟁점이 없을 때까지")}
        </label>
        <small>{composerHint(discussion, untilResolved)}</small>
      </form>
      : <p className="discussion-closed">{t("이 토론은 더 이어갈 수 없습니다. 채팅에서 새 토론을 요청하세요.")}</p>)}
  </div>;
}
