import { canManage, type ConnectionAccess } from "../../shared/computer-status";
import { apiOn, ApiError } from "../api";
import type { Json } from "../types";
import { t } from "./i18n";
import { accountTargets, type AccountTarget } from "./providers";

// 채팅을 이어갈 수 있는 컴퓨터(id가 null이면 메인).
export interface ContinueComputer { id: string | null; name: string; access?: ConnectionAccess }
export interface ContinueProject { id: number; name: string; path: string }
export interface ContinueOptions { provider: string; accountId: number | null; instruction: string; idempotencyKey?: string }
// 다른 컴퓨터로 옮길 때의 고른 곳.
export interface ContinuePlace { computer: ContinueComputer; projectId: number }
// 그 컴퓨터에서 이어갈 수 있는지. problem이 있으면 고를 수 없는 이유다.
export interface ContinuePlan { problem?: string; projects: ContinueProject[]; targets: AccountTarget[] }

const CHECK_LIMIT = { slowMs: 15_000, timeoutMs: 15_000 };
const post = (body?: unknown): RequestInit => ({ method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const blocked = (problem: string): ContinuePlan => ({ problem, projects: [], targets: [] });

// 그 컴퓨터가 이 기능을 모르는 옛 버전인지 본다. 없는 주소의 답에는 이유가 적히지 않는다.
export const isOutdated = (error: unknown): boolean => error instanceof ApiError && error.status === 404 && error.message === "HTTP 404";

// 그 컴퓨터의 WAM에서 답을 듣지 못한 오류인지 본다. 요청이 처리됐을 수도 있다. 아니면 이유를 듣고 거절된 것이라 확실히 처리되지 않았다(#406).
export function isUnreachable(error: unknown, nodeId: string | null): boolean {
  if (!(error instanceof ApiError)) return true;
  // 메인이 그 컴퓨터까지 전하다 실패하면 400이나 5xx로 답한다. 나머지 4xx는 메인이 보내기 전에 막은 것이다.
  if (nodeId !== null && !error.upstream) return error.status === 400 || error.status >= 500;
  // WAM은 거절하는 이유를 적는다. 이유 없는 5xx는 앞단 프록시가 대신 답한 것이다.
  return error.status >= 500 && error.message === `HTTP ${error.status}`;
}

// 이어갈 곳을 고르기 전에 컴퓨터마다 확인한다(#406). 느리거나 꺼진 컴퓨터가 나머지를 막지 않게 답이 오는 대로 알린다.
// 다른 컴퓨터로 넘어가지 않는 변경이 원래 컴퓨터에 남아 있는지는 원래 컴퓨터가 답하는 대로 reportUnsent로 알린다.
export async function checkContinuePlaces(from: { nodeId: string | null; chatId: number }, computers: ContinueComputer[], report: (id: string | null, plan: ContinuePlan) => void, reportUnsent: (unsent: boolean) => void): Promise<void> {
  let source: Json;
  try { source = (await apiOn(from.nodeId, `/chats/${from.chatId}/continuation`, { ...post({ metaOnly: true }), replyLimit: CHECK_LIMIT })).continuation; } catch (error) {
    const problem = isOutdated(error) ? t("지금 컴퓨터의 WAM 업데이트 필요") : isUnreachable(error, from.nodeId) ? t("지금 컴퓨터에 연결되지 않음") : (error as Error).message;
    for (const computer of computers) report(computer.id, blocked(problem));
    return;
  }
  reportUnsent(Boolean(source.git?.dirty || source.git?.unpushed));
  await Promise.all(computers.map(async (computer) => {
    if (!canManage(computer)) return report(computer.id, blocked(t("상태만 볼 수 있는 연결")));
    try {
      const { projects } = await apiOn(computer.id, "/chats/continue/projects", { ...post({ project: source.project }), replyLimit: CHECK_LIMIT }) as { projects: ContinueProject[] };
      if (!projects.length) return report(computer.id, blocked(t("같은 프로젝트 없음")));
      const [{ providers }, { accounts }] = await Promise.all(["/providers", "/agent-accounts"].map((path) => apiOn(computer.id, path, { replyLimit: CHECK_LIMIT })));
      const targets = accountTargets(providers, accounts);
      report(computer.id, targets.length ? { projects, targets } : blocked(t("켜 둔 AI 없음")));
    } catch (error) {
      report(computer.id, blocked(isOutdated(error) ? t("WAM 업데이트 필요") : isUnreachable(error, computer.id) ? t("연결되지 않음") : (error as Error).message));
    }
  }));
}

// 원래 컴퓨터에서 지난 대화를 받아 고른 컴퓨터에 새 채팅을 만든다(#406). 보고 있는 화면이 바뀌어도 처음 정한 두 컴퓨터에만 보낸다.
export async function continueElsewhere(from: { nodeId: string | null; name: string; chatId: number }, place: ContinuePlace, options: ContinueOptions): Promise<Json> {
  const { id, name } = place.computer;
  const { continuation } = await apiOn(from.nodeId, `/chats/${from.chatId}/continuation`, post()).catch((error: unknown) => {
    throw isOutdated(error) ? new Error(t("{computer}의 WAM이 다른 컴퓨터에서 이어하기를 지원하지 않습니다. 새 버전으로 업데이트해주세요.", { computer: from.name }))
      : isUnreachable(error, from.nodeId) ? new Error(t("{computer}에 연결하지 못했습니다. 새 채팅은 만들지 않았습니다.", { computer: from.name })) : error;
  });
  const { chat } = await apiOn(id, "/chats/continue", post({ ...options, continuation, projectId: place.projectId, computer: from.name })).catch((error: unknown) => {
    // 보낸 뒤에 끊기면 그쪽에서는 이미 만들었을 수 있다. 같은 키를 모르는 버전에서는 다시 누르면 둘이 될 수 있어 먼저 보게 한다.
    throw isOutdated(error) ? new Error(t("{computer}의 WAM이 다른 컴퓨터에서 이어하기를 지원하지 않습니다. 새 버전으로 업데이트해주세요.", { computer: name }))
      : isUnreachable(error, id) ? new Error(t("{computer}의 답을 받지 못했습니다. 새 채팅이 생겼는지 먼저 확인한 뒤 다시 시도해주세요.", { computer: name })) : error;
  });
  return chat;
}
