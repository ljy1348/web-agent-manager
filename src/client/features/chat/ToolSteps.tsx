import React, { useState } from "react";
import { ChevronRight } from "lucide-react";
import { DiffView, looksLikeDiff } from "../../lib/diff-view";
import { type ToolStepDetail, type ToolStepRow } from "../../message-display";

// 도구 실행 하나. 결과가 클 수 있어 펼쳤을 때만 본문을 그린다.
function ToolStep({ detail }: { detail: ToolStepDetail }): React.ReactElement {
  const [open, setOpen] = useState(false);
  return <details className="message-details" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>{detail.title}</summary>
    {open && (looksLikeDiff(detail.body) ? <DiffView diff={detail.body} path={detail.title} /> : <pre>{detail.body}</pre>)}
  </details>;
}

// 답변 사이의 도구 실행을 "파일 2개 수정, 명령 3개 실행" 한 줄로 보여주고, 누르면 펼친다. 도구 상세를 켰을 때만 나온다(#130).
export function ToolSteps({ row, open, onToggle }: { row: ToolStepRow; open: boolean; onToggle: () => void }): React.ReactElement {
  return <div className="tool-steps">
    <button type="button" aria-expanded={open} onClick={onToggle}><ChevronRight size={16} aria-hidden="true" />{row.summary}</button>
    {open && <div className="tool-steps-list">{row.details.map((detail, index) => <ToolStep key={index} detail={detail} />)}</div>}
  </div>;
}
