import type { AppDatabase } from "../core/database";
import type { Provider } from "../../shared/types";
import type { DockerState } from "../../shared/work-routing";
import type { SessionManager } from "./session-manager";

// 확인 채팅이 쉬고 있는데 이만큼 지나도 답이 끝나지 않으면 멈춘 것으로 본다.
const STALL_MS = 3 * 60_000;

// 새로 받은 코드로 일할 채팅을 여는 요청. place가 빈 글이면 이 컴퓨터다. targetChatId가 있으면 그 채팅에 이어서 시킨다.
export interface VerificationRequest { chatId: number; place: string; branch: string; bundle: string; prompt: string; provider: Provider; key: string; targetChatId?: number }
export interface DelegationState { delegation: { id: string; status: string; error?: string | null; target_chat_id: number | null; offline_since?: string | null }; result?: { response?: string } | null }
export interface VerificationRun { place: string; delegationId: string | null; chatId: number | null; idleSince: number | null }

export interface Computer { id: string; name: string; online: boolean }
// 확인할 수 있는 컴퓨터와 도커를 쓸 수 있는지를 함께 알려 준다(#214). 옛 버전 컴퓨터는 알 수 없어 null이다.
export async function placeOptions({ computers, docker }: { computers(): Promise<Computer[]>; docker(place: string): Promise<DockerState | null> }): Promise<{ computers: Array<Computer & { docker: DockerState | null }>; localDocker: DockerState | null }> {
  const at = (place: string): Promise<DockerState | null> => docker(place).catch(() => null);
  const [localDocker, others] = await Promise.all([at(""), computers().catch(() => []).then((items) => Promise.all(items.map(async (item) => ({ ...item, docker: item.online ? await at(item.id) : null }))))]);
  return { computers: others, localDocker };
}

// 맡긴 채팅의 답을 읽는다. 답이 왔으면 response, 꺼지거나 끊겨 답할 수 없으면 error, 아직이면 빈 값이다.
export async function readVerification(database: AppDatabase, run: VerificationRun, status: (delegationId: string) => Promise<unknown>, now: number): Promise<{ response?: string; error?: string }> {
  const { delegation, result } = await status(run.delegationId!) as DelegationState;
  run.chatId = delegation.target_chat_id;
  if (delegation.status === "completed") return { response: result?.response ?? "" };
  if (delegation.status === "failed") return { error: `확인하지 못했습니다. ${delegation.error ?? ""}`.trim() };
  const alive = run.place ? !delegation.offline_since
    : database.prepare("SELECT 1 FROM chats c WHERE c.id = ? AND (c.status = 'starting' OR (c.status = 'running' AND c.busy = 1) OR EXISTS (SELECT 1 FROM approvals a WHERE a.chat_id = c.id AND a.status = 'pending'))").get(run.chatId);
  if (alive) run.idleSince = null;
  else if (!run.idleSince) run.idleSince = now;
  else if (now - run.idleSince > STALL_MS) return { error: run.place ? "그 컴퓨터와 연결이 끊겨 확인하지 못했습니다." : "확인하던 채팅이 답을 끝내지 않고 멈췄습니다." };
  return {};
}

// 이 컴퓨터에서 연 확인 채팅을 닫는다. 다른 컴퓨터의 채팅은 그쪽에서 쉬면 스스로 닫히고, 사용자가 이어 쓰는 채팅은 닫지 않는다.
export async function stopVerifications(database: AppDatabase, sessions: Partial<Pick<SessionManager, "stop">>, runs: VerificationRun[], onError: (chatId: number, error: unknown) => void): Promise<void> {
  await Promise.all(runs.filter((run) => !run.place && run.chatId).map((run) => {
    if (!database.prepare("SELECT 1 FROM chats WHERE id = ? AND origin = 'delegation' AND status NOT IN ('stopped', 'stopping')").get(run.chatId)) return undefined;
    return sessions.stop?.(run.chatId!, null).catch((error: unknown) => onError(run.chatId!, error));
  }));
}
