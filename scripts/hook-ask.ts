import http from "node:http";
import process from "node:process";

// 기다리는 시간을 적지 않은 명령은 이전 버전에서 시작한 채팅의 것이다. 그때 CLI에 적은 한도는 600초다.
const OLD_LIMIT_SECONDS = 600;
// CLI가 훅을 끊으면 물어본 도구를 그대로 실행하는 공급자가 있어, 그보다 먼저 훅이 스스로 끝낸다.
const EARLY_MS = 30_000;
// 서버가 다시 시작하는 동안 다시 물어보는 시간
const RECONNECT_MS = 20_000;
// 컴퓨터가 잠들었다 깨어도 기한을 놓치지 않게, 남은 시간을 한 번에 재지 않고 자주 본다.
const CHECK_MS = 15_000;

// 답을 받았지만 받아들일 수 없어 다시 묻지 않을 실패
class Refused extends Error {}

// 한 번 묻고 답이 올 때까지 기다린다. 내장 fetch는 5분이 지나면 스스로 끊으므로(#432) 쓰지 않는다.
function post(url: string, headers: Record<string, string>, body: string, deadline: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method: "POST", agent: false, headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), ...headers } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => response.statusCode === 200 ? resolve(Buffer.concat(chunks).toString("utf8")) : reject(new Refused(`확인 요청 실패: ${response.statusCode}`)));
    });
    const check = (): void => { if (Date.now() >= deadline) request.destroy(new Refused("답을 기다리는 시간이 지났습니다.")); };
    const timer = setInterval(check, CHECK_MS);
    const last = setTimeout(check, Math.max(0, deadline - Date.now()));
    request.on("error", reject);
    request.on("close", () => { clearInterval(timer); clearTimeout(last); });
    request.end(body);
  });
}

// WAM에 묻고 사용자의 답을 기다린다. limitSeconds는 CLI가 이 훅을 기다려 주는 시간이다. 다시 연결해도 기한은 늘지 않는다.
export async function askServer(url: string, identity: Record<string, string>, body: string, limitSeconds?: string): Promise<string> {
  const startedAt = Date.now() - Math.round(process.uptime() * 1_000);
  const deadline = startedAt + (Number(limitSeconds) || OLD_LIMIT_SECONDS) * 1_000 - EARLY_MS;
  const headers = { ...identity, "X-WAM-Hook-Started": String(startedAt), "X-WAM-Hook-Deadline": String(deadline) };
  for (let failedAt = 0; ;) {
    const askedAt = Date.now();
    try {
      return await post(url, headers, body, deadline);
    } catch (error) {
      // 연결돼 기다리던 중에 끊겼으면 그때부터 다시 센다.
      if (!failedAt || Date.now() - askedAt > RECONNECT_MS) failedAt = Date.now();
      if (error instanceof Refused || Date.now() >= deadline || Date.now() - failedAt > RECONNECT_MS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
}
