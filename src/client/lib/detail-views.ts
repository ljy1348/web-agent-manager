import { api, getActiveFederationNode } from "../api";
import { lastView, rememberView } from "./last-view";

// 다시 요청하기 전에 기다리는 시간. 서버가 바로 답하는 작은 조회에만 쓴다.
const WAITS_MS = [3_000, 5_000, 10_000];
// 상세 정보 창의 칸과 응답에서 내용이 든 이름. 각 칸은 `이름:채팅 번호`로 기억한다.
const DETAIL_VIEWS = { "security-scan": "scan", assignment: "assignment", goal: "goal", "pr-watch": "watch", "limit-handover": "handover" } as const;

// 화면이 다시 보일 때까지 기다린다.
const visible = (): Promise<void> => new Promise((resolve) => {
  const check = (): void => { if (document.visibilityState === "hidden") return; document.removeEventListener("visibilitychange", check); resolve(); };
  document.addEventListener("visibilitychange", check); check();
});

// 앱으로 돌아온 직후에는 끊긴 연결로 요청이 나가 답이 오지 않을 때가 있다. 오래 기다리지 않고 끊은 뒤 다시 요청한다(#264).
export async function quickApi(path: string): Promise<any> {
  for (let attempt = 0; ; attempt += 1) {
    const controller = new AbortController(); const timer = window.setTimeout(() => controller.abort(), WAITS_MS[attempt]);
    try {
      // 멈춘 요청이 브라우저 캐시를 잡고 있을 수 있어 다시 요청할 때는 캐시를 거치지 않는다.
      return await api(path, { signal: controller.signal, ...(attempt ? { cache: "reload" as const } : {}) });
    } catch (error) {
      if (!controller.signal.aborted || attempt === WAITS_MS.length - 1) throw error;
    } finally { window.clearTimeout(timer); }
    await visible();
  }
}

// 상세 정보 창을 열었을 때 바로 보이도록 칸의 내용을 미리 받아 둔다. 이미 받아 둔 칸은 다시 받지 않는다.
export function preloadDetail(chatId: number): void {
  const node = getActiveFederationNode();
  for (const [name, field] of Object.entries(DETAIL_VIEWS)) {
    const key = `${name}:${chatId}`;
    if (lastView(key)) continue;
    void quickApi(`/chats/${chatId}/${name}`).then((data) => { if (field in data && getActiveFederationNode() === node && !lastView(key)) rememberView(key, { value: data[field] }, node); }).catch(() => undefined);
  }
}
