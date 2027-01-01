// 입력창 초안에서 올린 파일 표시만 떼어 카드로 보여주기 위한 도구(#233).
// 초안에는 지금까지처럼 `[첨부: 경로]` 줄로 남겨, 채팅을 옮기거나 전송에 실패해도 파일이 따라다닌다.
const UPLOADED_LINE = /^\[첨부: (\.(?:web-agent-manager|myagent)-uploads\/[1-9]\d*\/[^/]+)\]$/;

export interface DraftParts { body: string; attachments: string[] }

// 초안을 사용자가 쓴 글과 올린 파일 경로로 나눈다. 사용자가 직접 적은 다른 첨부 표시는 글로 남긴다.
export function splitDraft(draft: string): DraftParts {
  const body: string[] = [];
  const attachments: string[] = [];
  for (const line of draft.split("\n")) {
    const path = UPLOADED_LINE.exec(line.trim())?.[1];
    if (!path) body.push(line);
    else if (!attachments.includes(path)) attachments.push(path);
  }
  return { body: body.join("\n"), attachments };
}

// 글과 파일을 다시 하나의 초안으로 합친다. 파일은 늘 글 뒤에 둔다.
export function joinDraft({ body, attachments }: DraftParts): string {
  return [...(body ? [body] : []), ...attachments.map((path) => `[첨부: ${path}]`)].join("\n");
}

// 보내지 못한 글을 되돌린다. 그 사이 새로 쓴 글과 파일이 있으면 지우지 않고 뒤에 이어 둔다(#308).
export function prependDraft(failed: string, current: string): string {
  if (!current.trim()) return failed;
  const [first, second] = [splitDraft(failed), splitDraft(current)];
  return joinDraft({ body: [first.body.trimEnd(), second.body].filter((text) => text.trim()).join("\n\n"), attachments: [...new Set([...first.attachments, ...second.attachments])] });
}

// 저장할 때 붙은 `시각_난수_`를 뺀 원래 파일 이름을 돌려준다(#103).
export function attachmentName(path: string): string {
  return (path.replaceAll("\\", "/").split("/").pop() ?? path).replace(/^\d{13}_[0-9a-f]{8}_(?=.)/, "");
}
