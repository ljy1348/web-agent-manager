import React, { useState } from "react";
import { ChevronRight } from "lucide-react";
import { DiffView, looksLikeDiff } from "../../lib/diff-view";
import { toolStepTitle, type ToolStepRow } from "../../message-display";

// 도구 실행 하나. 결과가 클 수 있어 펼쳤을 때만 본문을 그린다.
function ToolStep({ detail }: { detail: string }): React.ReactElement {
  const [open, setOpen] = useState(false);
  return <details className="message-details" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>{toolStepTitle(detail)}</summary>
    {open && (looksLikeDiff(detail) ? <DiffView diff={detail} /> : <pre>{detail}</pre>)}
  </details>;
}

// 답변 사이에 숨은 도구 실행을 "파일 2개 수정, 명령 3개 실행" 한 줄로 보여주고, 누르면 펼친다(#130).
export function ToolSteps({ row, open, onToggle }: { row: ToolStepRow; open: boolean; onToggle: () => void }): React.ReactElement {
  return <div className="tool-steps">
    <button type="button" aria-expanded={open} onClick={onToggle}><ChevronRight size={16} aria-hidden="true" />{row.summary}</button>
    {open && <div className="tool-steps-list">{row.details.map((detail, index) => <ToolStep key={index} detail={detail} />)}</div>}
  </div>;
}
