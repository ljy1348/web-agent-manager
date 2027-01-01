import { serverText, t } from "./lib/i18n";

let csrfToken = "";
let activeFederationNodeId: string | null = null;

// 중앙(로컬) WAM에만 존재하는 인증·연결 관리·모바일·허브 전용 API는 원격 컴퓨터 선택 중에도 로컬로 보낸다.
const LOCAL_ONLY_API_PATH = /^\/(?:auth|federation|mobile|admin|webhook|project-transfers|quick-prompts|logs\/client)(?:\/|\?|$)/;

// 현재 워크스페이스가 가리키는 연결 컴퓨터 ID를 바꾼다(null이면 이 컴퓨터).
export function setActiveFederationNode(nodeId: string | null): void {
  activeFederationNodeId = nodeId && nodeId.trim() ? nodeId.trim() : null;
}

export function getActiveFederationNode(): string | null {
  return activeFederationNodeId;
}

// 활성 컴퓨터 컨텍스트에 맞춰 브라우저에서 호출할 실제 `/api/...` URL을 만든다.
export function resolveApiUrl(path: string, nodeId: string | null = activeFederationNodeId): string {
  if (nodeId && !LOCAL_ONLY_API_PATH.test(path)) {
    return `/api/federation/nodes/${encodeURIComponent(nodeId)}/api${path}`;
  }
  return `/api${path}`;
}

// 어느 화면의 요청에서든 세션 만료(401)를 발견하면 App이 즉시 로그인 화면으로 전환한다.
// 로그인 폼은 api()가 아닌 자체 fetch를 사용하므로 잘못된 비밀번호 401과는 섞이지 않는다.
export const AUTHENTICATION_REQUIRED_EVENT = "web-agent-manager:authentication-required";
// 서버가 필수 업데이트로 요청을 막으면(426) App이 업데이트 화면으로 바꾼다(#118).
export const UPDATE_REQUIRED_EVENT = "web-agent-manager:update-required";

export class ApiError extends Error {
  // original은 서버가 보낸 한국어 문장이다. 번역한 message 대신 어떤 오류인지 견줄 때 쓴다. upstream은 연결된 컴퓨터가 직접 답한 오류라는 뜻이다.
  constructor(message: string, readonly status: number, readonly original = message, readonly upstream = false) {
    super(message);
    this.name = "ApiError";
  }
}

// 성공 응답을 받다가 연결이 끊긴 경우. fetch의 네트워크 오류와 똑같이 다루도록 TypeError로 둔다(#242).
export class InterruptedResponseError extends TypeError {
  constructor() {
    super(t("응답을 받는 중에 연결이 끊겼습니다. 다시 시도해 주세요."));
    this.name = "InterruptedResponseError";
  }
}

export function notifyAuthenticationRequired(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(AUTHENTICATION_REQUIRED_EVENT));
}

// 서버가 403으로 막은 원인. reauth=최근 본인 확인 필요, network=외부망이라 내부망 전용 작업 차단.
export type SecurityBlockReason = "reauth" | "network" | "mfa";
// 원인 안내창을 띄우는 App 처리기. 재인증을 마치면 true를 돌려 원래 요청을 재시도하게 한다.
export type SecurityBlockHandler = (reason: SecurityBlockReason, message: string) => Promise<boolean>;
let securityBlockHandler: SecurityBlockHandler | null = null;
let pendingReauthentication: Promise<boolean> | null = null;

// App이 공통 차단 안내창 처리기를 등록·해제한다.
export function setSecurityBlockHandler(handler: SecurityBlockHandler | null): void {
  securityBlockHandler = handler;
}

// 여러 요청이 동시에 재인증에 걸려도 안내창은 하나만 띄우고 그 결과를 함께 쓴다.
export function requestReauthentication(message: string): Promise<boolean> {
  if (!securityBlockHandler) return Promise.resolve(false);
  pendingReauthentication ??= securityBlockHandler("reauth", message).catch(() => false).finally(() => { pendingReauthentication = null; });
  return pendingReauthentication;
}

// 후속 쓰기 API 요청에 붙일 CSRF 토큰을 갱신한다.
export function setCsrfToken(token: string): void {
  csrfToken = token;
}

// 로그 전송처럼 api() 밖에서 직접 fetch할 때 쓸 현재 CSRF 토큰을 돌려준다.
export function getCsrfToken(): string {
  return csrfToken;
}

// TODO(임시 상세 로그): API 인/아웃 전체 기록. 문제가 안정화되면 제거하거나 레벨을 낮춘다.
// 로그에 남기기 전에 비밀 값(password·token 등)을 마스킹하고 길이를 제한한다.
function maskForLog(value: unknown): string {
  try {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (!text) return "";
    const masked = text.replace(/("[^"]*(?:password|passphrase|token|secret|one.?time.?code)[^"]*"\s*:\s*)"[^"]*"/gi, '$1"***"');
    return masked.length > 1500 ? `${masked.slice(0, 1500)}…` : masked;
  } catch {
    return "[unserializable]";
  }
}

// 저장하지 않기로 한 응답. 콘솔 기록은 서버의 로그 파일로도 가므로 내용을 남기지 않는다(#276).
const UNLOGGED_REPLY = /\/system\/services\/logs(?:\?|$)/;

// 인증·CSRF를 포함해 JSON API를 호출한다.
export function api(path: string, options: RequestInit = {}): Promise<any> {
  return apiOn(activeFederationNodeId, path, options);
}

// 답을 얼마나 기다릴지 정한다. 본인 확인 창이 떠 있는 시간은 세지 않도록 요청 한 번마다 새로 잰다(#307).
export interface ReplyLimit { slowMs: number; timeoutMs: number; onSlow?: () => void }
export type ApiOptions = RequestInit & { replyLimit?: ReplyLimit };

// 답이 늦으면 알리고, 너무 늦으면 요청을 끊는다. 답을 받으면 stop을 부른다.
function watchReply(limit: ReplyLimit | undefined): { signal?: AbortSignal; stop: () => void } {
  if (!limit) return { stop: () => undefined };
  const controller = new AbortController();
  const slow = setTimeout(() => limit.onSlow?.(), limit.slowMs);
  const timeout = setTimeout(() => controller.abort(), limit.timeoutMs);
  return { signal: controller.signal, stop: () => { clearTimeout(slow); clearTimeout(timeout); } };
}

// 지금 보고 있는 컴퓨터와 상관없이 정한 컴퓨터(null이면 메인)의 API를 호출한다(#297).
export function apiOn(nodeId: string | null, path: string, options: ApiOptions = {}): Promise<any> {
  return requestApi(path, options, false, nodeId).catch((error: unknown) => {
    // 조회는 다시 해도 안전하므로 끊긴 응답이면 처음 보낸 컴퓨터에서 한 번 더 받는다.
    if (error instanceof InterruptedResponseError && ["GET", "HEAD"].includes(options.method ?? "GET")) return requestApi(path, options, false, nodeId);
    throw error;
  });
}

// 관리 화면에서 정한 컴퓨터(null이면 메인)의 주소. apiOn과 달리 관리자 설정도 그 컴퓨터로 보낸다(#299).
export function computerUrl(nodeId: string | null, path: string): string {
  return nodeId ? `/api/federation/nodes/${encodeURIComponent(nodeId)}/api${path}` : `/api${path}`;
}

// 정한 컴퓨터의 관리 API를 호출한다. 이 기능을 모르는 이전 버전이면 무엇을 해야 하는지 알려 준다.
export function manageApi(nodeId: string | null, path: string, options: RequestInit = {}): Promise<any> {
  return requestApi(nodeId ? `/federation/nodes/${encodeURIComponent(nodeId)}/api${path}` : path, options, false, null).catch((error: unknown) => {
    // 없는 주소에는 이유가 적히지 않는다. 이유가 있으면 지운 백업이나 끝난 터미널처럼 실제로 없는 것이다(#303).
    if (nodeId && error instanceof ApiError && (error.status === 401 || error.message === "HTTP 404")) throw new ApiError(error.status === 401
      ? t("이 컴퓨터의 WAM이 이 기능을 모르는 이전 버전이거나 연결이 해제됐습니다. 업데이트하거나 다시 연결해 주세요.")
      : t("이 컴퓨터의 WAM이 이 기능을 모르는 이전 버전입니다. 업데이트해 주세요."), error.status);
    throw error;
  });
}

// 재인증 후 재시도는 1회만 하도록 retried로 구분한다. 재인증 가드는 라우트 실행 전에 막으므로 재시도해도 작업이 두 번 실행되지 않는다.
async function requestApi(path: string, options: ApiOptions, retried: boolean, nodeId: string | null = activeFederationNodeId): Promise<any> {
  const headers = new Headers(options.headers);
  if (options.body && !(options.body instanceof FormData)) headers.set("Content-Type", "application/json");
  if (options.method && !["GET", "HEAD"].includes(options.method)) headers.set("x-csrf-token", csrfToken);
  const method = options.method ?? "GET";
  const startedAt = Date.now();
  const requestBody = options.body instanceof FormData ? "[FormData]" : options.body ? maskForLog(options.body) : "";
  const { replyLimit, ...init } = options;
  const reply = watchReply(replyLimit);
  let response: Response;
  try {
    response = await fetch(resolveApiUrl(path, nodeId), { ...init, headers, ...(reply.signal ? { signal: reply.signal } : {}) });
  } catch (error) {
    reply.stop();
    console.debug("[web-agent-manager:api]", method, path, "network-error", { ms: Date.now() - startedAt, in: requestBody, error: String(error) });
    throw error;
  }
  if (response.status === 204) {
    reply.stop();
    console.debug("[web-agent-manager:api]", method, path, 204, { ms: Date.now() - startedAt, in: requestBody, out: "" });
    return null;
  }
  // 앱을 뒤로 보내면 본문이 중간에 끊긴다. 빈 성공 응답으로 넘기면 화면이 없는 값을 읽다 멈춘다(#242).
  const data = await response.text().then((text) => (text ? JSON.parse(text) : {})).catch(() => {
    if (response.ok) throw new InterruptedResponseError();
    return {};
  }).finally(reply.stop);
  console.debug("[web-agent-manager:api]", method, path, response.status, { ms: Date.now() - startedAt, in: requestBody, out: UNLOGGED_REPLY.test(path) ? "[not logged]" : maskForLog(data) });
  if (!response.ok) {
    await handleFailure(response.status, response.headers.get(UPSTREAM_HEADER), data, retried);
    return requestApi(path, options, true, nodeId);
  }
  return data;
}

// 연결된 컴퓨터가 직접 답한 것임을 알리는 응답 헤더
const UPSTREAM_HEADER = "x-wam-federation-upstream";

// 실패한 답을 판단한다. 로그인·필수 업데이트·차단 안내를 하고 오류를 던진다. 본인 확인을 마쳐 다시 보내도 되면 그냥 끝난다.
// 보통 요청과 파일 올리기가 함께 쓴다.
async function handleFailure(status: number, upstreamHeader: string | null, data: any, retried: boolean): Promise<void> {
  const message = serverText(data) || `HTTP ${status}`;
  // 원격 WAM이 중계한 응답은 이 WAM의 세션·네트워크로 해결할 수 없으므로 전역 처리하지 않는다.
  const upstream = upstreamHeader === "1";
  if (status === 401 && !upstream) notifyAuthenticationRequired();
  if (status === 426 && !upstream && typeof window !== "undefined") window.dispatchEvent(new Event(UPDATE_REQUIRED_EVENT));
  if (status === 403 && !upstream) {
    if (data.reauthRequired === true && !retried) {
      if (await requestReauthentication(message)) return;
    } else if (data.networkRestricted === true) void securityBlockHandler?.(data.mfaUnlocks === true ? "mfa" : "network", message);
  }
  throw new ApiError(message, status, typeof data.error === "string" ? data.error : message, upstream);
}

// fetch는 업로드 진행률을 알려주지 않아 큰 파일은 진행 상황 없이 멈춘 것처럼 보인다.
// XMLHttpRequest의 upload.onprogress로 퍼센트를 받아 onProgress에 전달한다.
export function uploadFile(path: string, form: FormData, onProgress?: (fraction: number) => void, nodeId: string | null = activeFederationNodeId, retried = false): Promise<any> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", resolveApiUrl(path, nodeId));
    xhr.setRequestHeader("x-csrf-token", csrfToken);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded / event.total);
    };
    xhr.onerror = () => reject(new Error(t("네트워크 오류로 업로드에 실패했습니다.")));
    xhr.onload = () => {
      let data: any = {};
      try { data = xhr.responseText ? JSON.parse(xhr.responseText) : {}; } catch { /* 빈 응답 등은 무시 */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else handleFailure(xhr.status, xhr.getResponseHeader(UPSTREAM_HEADER), data, retried).then(() => uploadFile(path, form, onProgress, nodeId, true)).then(resolve, reject);
    };
    xhr.send(form);
  });
}
