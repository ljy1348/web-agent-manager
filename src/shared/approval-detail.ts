import { fillText, phrase, type LocalizedText } from "./i18n";

type Fields = Record<string, unknown>;
// 고른 언어로 바꾸는 함수. 화면이 넘기고, 넘기지 않으면 한국어로 적는다.
type Say = (label: LocalizedText) => string;
const korean: Say = ({ text, values }) => fillText(text, values);

const record = (value: unknown): Fields | null => value && typeof value === "object" && !Array.isArray(value) ? value as Fields : null;
const shown = (value: unknown): string => typeof value === "string" ? value : JSON.stringify(value, null, 1) ?? "";

// 바꿀 파일을 경로와 바뀐 줄로 적는다. 모르는 모양이면 받은 값을 그대로 보여준다.
function changeText(changes: unknown): string {
  const items = Array.isArray(changes) ? changes.map(record) : [];
  if (!items.length || !items.every((item) => typeof item?.path === "string" && typeof item.diff === "string")) return shown(changes);
  return items.map((item) => { const kind = record(item!.kind); const moved = kind?.move_path ? ` → ${shown(kind.move_path)}` : ""; return `${item!.path}${kind?.type ? ` (${shown(kind.type)})` : ""}${moved}\n${item!.diff}`; }).join("\n\n");
}

// 세션 허용을 눌렀을 때 실제로 적용할 권한과, 카드에 보여줄 설명. 설명할 수 없는 제안은 적용하지 않는다.
export function sessionPermissions(suggestions: unknown, say: Say = korean): { apply: Fields[]; labels: string[] } {
  const apply: Fields[] = []; const labels: string[] = [];
  for (const item of Array.isArray(suggestions) ? suggestions.map(record) : []) {
    if (!item) continue;
    const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
    if (item.type === "setMode" && item.mode === "acceptEdits") labels.push(say({ text: phrase("앞으로의 파일 편집을 묻지 않음") }));
    else if (item.type === "addDirectories" && strings(item.directories).length) labels.push(say({ text: phrase("접근할 폴더 추가: {folders}"), values: { folders: strings(item.directories).join(", ") } }));
    else if (item.type === "addRules" && item.behavior === "allow" && Array.isArray(item.rules) && item.rules.length) {
      const tools = item.rules.map((rule) => { const { toolName, ruleContent } = record(rule) ?? {}; return ruleContent ? `${shown(toolName)}(${shown(ruleContent)})` : say({ text: phrase("{tool} 전체"), values: { tool: shown(toolName) } }); });
      labels.push(say({ text: phrase("묻지 않고 허용: {tools}"), values: { tools: tools.join(", ") } }));
    } else continue;
    apply.push({ ...item, destination: "session" });
  }
  return { apply, labels };
}

export interface ApprovalDetail {
  title: string;
  // 요청에 든 값을 하나도 빼지 않고 담는다. 이름이 빈 칸은 제목 바로 아래 보여주는 대표 내용이다.
  fields: Array<{ name: string; value: string }>;
  session: string[];
  // 요청의 일부만 읽었거나 실행할 내용을 받지 못했다. 이때는 허용할 수 없다.
  incomplete: boolean;
}

// 승인 카드에 보여줄 내용을 만든다.
export function approvalDetail(requestType: string, payload: Fields, say: Say = korean): ApprovalDetail {
  const incomplete = payload.incomplete === true;
  const app = record(payload.detail);
  if (requestType === "app_server_command_execution" || requestType === "app_server_file_change") {
    const names: Record<string, string> = { command: "", cwd: phrase("작업 폴더"), reason: phrase("이유"), grantRoot: phrase("쓰기를 허용할 폴더"), changes: phrase("바꿀 파일"), additionalPermissions: phrase("추가로 허용할 권한"), networkApprovalContext: phrase("접속할 곳"), environmentId: phrase("실행 환경") };
    return { title: requestType === "app_server_command_execution" ? say({ text: phrase("명령 실행") }) : say({ text: phrase("파일 변경") }), fields: Object.entries(app ?? {}).map(([name, value]) => ({ name: names[name] ? say({ text: names[name] }) : names[name] ?? name, value: name === "changes" ? changeText(value) : shown(value) })), session: [], incomplete };
  }
  if (requestType === "permission" && (payload.tool_name || payload.tool_input)) {
    const input = record(payload.tool_input) ?? {};
    const main = ["plan", "command", "file_path", "path"].find((name) => typeof input[name] === "string");
    const names = Object.keys(input).filter((name) => input[name] != null).sort((left, right) => Number(right === main) - Number(left === main));
    // 작업 폴더 밖을 건드리는 요청은 어디를 건드리는지 먼저 보여준다(#268).
    const outside = Array.isArray(payload.outside) ? [{ name: say({ text: phrase("작업 폴더 밖") }), value: payload.outside.map(shown).join("\n") }] : [];
    return { title: String(payload.tool_name ?? say({ text: phrase("이름 없는 도구") })), fields: [...outside, ...names.map((name) => ({ name: name === main ? "" : name, value: shown(input[name]) }))], session: sessionPermissions(payload.permission_suggestions, say).labels, incomplete };
  }
  return { title: "", fields: [{ name: "", value: String(payload.summary || requestType) }], session: [], incomplete };
}
