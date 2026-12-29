import React, { useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import type { Json } from "../../types";
import type { CliQueueState } from "../../../shared/types";
import { queuedText } from "../../message-display";

const COLLAPSED_KEY = "web_agent_manager_queue_collapsed";

interface PromptQueuePanelProps {
  items: Json[];
  cliQueue: CliQueueState;
  providerLabel: string;
  canInterrupt: boolean;
  onError: (message: string) => void;
  onEdit: (entryId: string, text: string) => Promise<void>;
  onSendToCli: (entryId: string) => Promise<void>;
  onInterruptSend: (entryId: string) => Promise<void>;
  onCancel: (entryId: string) => Promise<void>;
  onSendCliNow: () => Promise<void>;
}

// WAM이 들고 있는 요청과 CLI가 이미 받아 둔 요청을 나눠 보여준다. 접으면 개수만 남는다(#133).
export function PromptQueuePanel(props: PromptQueuePanelProps): React.JSX.Element | null {
  const { items, cliQueue } = props;
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSED_KEY) === "1");
  // CLI에 이미 들어간 요청은 더 할 일이 없는 경우가 많아 늘 접힌 채로 나온다(#157).
  const [cliOpen, setCliOpen] = useState(false);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  if (!items.length && !cliQueue.items.length) return null;

  const cliOnly = !items.length;
  const hidden = cliOnly ? !cliOpen : collapsed;
  // 접은 상태를 기억해 다음에 대기 요청이 생겨도 그대로 둔다. CLI 대기열만 있을 때는 기억하지 않는다.
  function toggle(): void {
    if (cliOnly) { setCliOpen(!cliOpen); return; }
    localStorage.setItem(COLLAPSED_KEY, collapsed ? "0" : "1");
    setCollapsed(!collapsed);
  }
  // 버튼 하나의 요청을 보내고 실패하면 입력창 아래에 이유를 보여준다.
  async function run(id: string, action: () => Promise<void>, fallback: string): Promise<void> {
    setBusyId(id);
    props.onError("");
    try { await action(); } catch (error) { props.onError(error instanceof Error ? error.message : fallback); } finally { setBusyId(null); }
  }
  // 고친 내용을 저장하고 편집을 닫는다.
  function save(): void {
    const draft = editing;
    if (!draft?.text.trim()) return;
    void run(draft.id, async () => { await props.onEdit(draft.id, draft.text.trim()); setEditing(null); }, "대기 요청을 수정하지 못했습니다.");
  }

  // 전달 여부를 사용자가 확인해야 하는 요청은 접어 두어도 드러나야 한다.
  const failed = items.filter((item) => item.status === "failed").length;
  const counts = [items.length ? `WAM ${items.length}` : "", cliQueue.items.length ? `${props.providerLabel} ${cliQueue.items.length}` : ""].filter(Boolean).join(" · ");
  return <section className="queued-prompts-panel" aria-label="대기 중인 요청">
    <button type="button" className="queue-toggle" aria-expanded={!hidden} onClick={toggle}>
      <strong>대기 요청</strong><span>{counts}</span>{failed > 0 && <em>확인 필요 {failed}</em>}
      <i>{hidden ? "펼치기" : "숨기기"}{hidden ? <ChevronUp size={16} aria-hidden /> : <ChevronDown size={16} aria-hidden />}</i>
    </button>
    {!hidden && <div className="queued-prompts-list">
      {cliQueue.items.length > 0 && <div className="queue-group" role="group" aria-label={`${props.providerLabel} 대기열`}>
        <div className={`queue-group-head${cliOpen ? "" : " is-closed"}`}>
          <strong>{props.providerLabel} 대기열</strong>
          {cliOpen ? <small>이미 CLI에 들어갔습니다. 하던 작업 사이에 읽거나 끝나면 실행합니다.</small> : <small>{cliQueue.items.length}개가 CLI에 있습니다</small>}
          {!cliOnly && <button type="button" aria-expanded={cliOpen} aria-label={`${props.providerLabel} 대기열 ${cliOpen ? "숨기기" : "펼치기"}`} onClick={() => setCliOpen(!cliOpen)}>{cliOpen ? "숨기기" : "펼치기"}</button>}
          {cliOpen && cliQueue.canSendNow && props.canInterrupt && <button type="button" disabled={busyId !== null} onClick={() => {
            if (!window.confirm(`지금 하던 작업을 멈추고 ${props.providerLabel} 대기열의 요청 ${cliQueue.items.length}개를 바로 실행할까요?`)) return;
            void run("cli", props.onSendCliNow, "바로 실행하지 못했습니다.");
          }}>{busyId === "cli" ? "보내는 중…" : "멈추고 바로 실행"}</button>}
        </div>
        {cliOpen && cliQueue.items.map((text, index) => {
          const { sender, body } = queuedText(text);
          return <p className="queued-prompt-text" key={`${index}:${text.slice(0, 40)}`}>{sender && <small>{sender}</small>}{body}</p>;
        })}
      </div>}
      {items.length > 0 && <div className="queue-group" role="group" aria-label="WAM 대기열">
        <div className="queue-group-head">
          <strong>WAM 대기열</strong>
          <small>지금 작업이 끝나면 차례로 보냅니다.</small>
        </div>
        {items.map((item, index) => {
          const draft = editing && editing.id === item.id ? editing.text : null;
          const isSending = item.status === "sending" || busyId === item.id;
          const needsCheck = item.status === "failed";
          return <article className={`queued-prompt-card${isSending ? " is-sending" : ""}${needsCheck ? " is-failed" : ""}`} key={item.id}>
            {draft !== null ? <div className="queued-prompt-editor">
              <textarea rows={3} aria-label="대기 요청 내용" value={draft} onChange={(event) => setEditing({ id: item.id, text: event.target.value })}
                onKeyDown={(event) => { if ((event.ctrlKey || event.metaKey) && event.key === "Enter") { event.preventDefault(); save(); } }} />
              <div className="queued-prompt-actions">
                <button type="button" className="primary" disabled={isSending || !draft.trim()} onClick={save}>저장</button>
                <button type="button" disabled={isSending} onClick={() => setEditing(null)}>닫기</button>
              </div>
            </div> : <>
              <p className="queued-prompt-text">{(isSending || needsCheck || items.length > 1) && <span className={`delivery-state ${isSending ? "starting" : needsCheck ? "delivery_unknown" : "queued_busy"}`}>{isSending ? "전송 중…" : needsCheck ? "전달 확인 필요" : `${index + 1}번째`}</span>}{item.text}</p>
              <div className="queued-prompt-actions">
                <button type="button" disabled={isSending} onClick={() => { setEditing({ id: item.id, text: String(item.text || "") }); props.onError(""); }}>수정</button>
                <button type="button" disabled={isSending} title="하던 작업을 멈추지 않고 CLI에 바로 넘깁니다" onClick={() => void run(item.id, () => props.onSendToCli(item.id), "대기 요청을 보내지 못했습니다.")}>{needsCheck ? "다시 보내기" : "CLI로 보내기"}</button>
                {props.canInterrupt && !needsCheck && <button type="button" disabled={isSending} title="하던 작업을 멈추고 이 요청을 바로 실행합니다" onClick={() => void run(item.id, () => props.onInterruptSend(item.id), "멈추고 보내지 못했습니다.")}>멈추고 보내기</button>}
                <button type="button" className="danger" disabled={isSending} onClick={() => void run(item.id, () => props.onCancel(item.id), "대기 요청을 취소하지 못했습니다.")}>취소</button>
              </div>
            </>}
            {item.error && <div className="queued-prompt-error">{item.error}</div>}
          </article>;
        })}
      </div>}
    </div>}
  </section>;
}
