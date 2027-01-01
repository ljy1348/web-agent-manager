import React from "react";

// 번역한 문장의 {이름} 자리에 링크나 코드 같은 화면 요소를 넣는다. 언어마다 어순이 달라 문장을 잘라 붙이지 않는다(#280).
export function withNodes(text: string, nodes: Record<string, React.ReactNode>): React.ReactElement {
  return <>{text.split(/\{(\w+)\}/).map((part, index) => <React.Fragment key={index}>{index % 2 && Object.hasOwn(nodes, part) ? nodes[part] : index % 2 ? `{${part}}` : part}</React.Fragment>)}</>;
}
