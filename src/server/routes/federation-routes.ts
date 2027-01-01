import { Router, type NextFunction, type Request, type Response } from "express";
import type { AppDatabase } from "../core/database";
import { requestReauthentication, requireAdmin, requireNonTemporarySession, type AuthenticatedRequest } from "../core/auth";
import { clientNetworkHeaders, isMainOnlyRoute, requiresTrustedNetworkOrMfa, requireTrustedNetworkOrMfa } from "../core/network";
import { createFederationAgentToken, FederationService } from "../services/federation";
import type { FederationPairingService, FederationUplinkService } from "../services/federation-pairing";
import { isTunnelSocket, uplinkOf } from "../services/tunnel-uplink";
import { writeAudit } from "../core/audit";
import type { PushEventJournal } from "../services/push-event-journal";
import type { KeepaliveOwner } from "../services/keepalive-owner";
import { resolveRemoteChatLink } from "../services/federation-push-poller";
import { parseConnectionAccess } from "../../shared/computer-status";
import { isRemoteChatLink } from "../../shared/remote-chat-link";
import { createLogger } from "../core/logger";
import { stunServers, type DirectLinks, type DirectLinkSettings } from "../services/direct-links";
import type { DirectTransport } from "../services/direct-transport";
import { errorBody } from "../core/text-error";
import { phrase } from "../../shared/i18n";

// 중계한 콘텐츠에 붙이는 정책. 파일 API의 HTML·PDF 미리보기와 같은 기준이다.
const RELAYED_CONTENT_POLICY = "sandbox; default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; script-src 'none'; connect-src 'none'; frame-src 'none'; form-action 'none'; frame-ancestors 'self'";
const RELAYED_PDF_POLICY = "default-src 'none'; frame-ancestors 'self'";

const log = createLogger("federation");

// 연결된 컴퓨터가 거부한 이유를 응답 본문에서 읽는다. 이유는 그 컴퓨터의 기록에만 남아 이 서버에서는 원인을 알 수 없었다(#131).
function upstreamError(body: Uint8Array): string | undefined {
  try {
    const message = JSON.parse(Buffer.from(body).toString("utf8")).error;
    return typeof message === "string" ? message.slice(0, 300) : undefined;
  } catch {
    return undefined;
  }
}

// 통로로 들어온 요청은 연결 토큰으로 인증된 것만 받는다. 메인이 침해돼도 로그인·내부 훅 주소에는 닿지 못한다(#167).
export function restrictTunnelRequests(request: AuthenticatedRequest, response: Response, next: NextFunction): void {
  if (isTunnelSocket(request.socket) && !request.federationAuthenticated) { response.status(401).json({ error: phrase("연결 토큰이 필요합니다.") }); return; }
  next();
}

// 링크를 붙여넣은 컴퓨터가 로그인 없이 부르는 짝 맺기 API. 일회용 링크를 아는 상대만 통과한다(#167).
export function createFederationPairRouter(database: AppDatabase, pairing: FederationPairingService): Router {
  const router = Router();
  router.post("/federation/pair", (request, response, next) => {
    try {
      const { sealed, node } = pairing.accept(request.body);
      writeAudit(database, null, "federation.pair", "federation_node", node.id, { name: node.name });
      response.status(201).json({ sealed });
    } catch (error) { next(error); }
  });
  return router;
}

// 연결 링크 만들기(메인)와 받은 링크로 연결하기(PC) API를 만든다(#167).
export function createFederationLinkRouter(database: AppDatabase, pairing: FederationPairingService, uplinks: FederationUplinkService, direct?: { transport: DirectTransport; settings: DirectLinkSettings; links: DirectLinks }): Router {
  const router = Router();
  // 메인이 보낸 접속 정보에 답한다. 링크로 만든 통로로 온 요청만 받는다(#167).
  router.post("/federation/direct", (request: AuthenticatedRequest, response) => {
    const uplink = uplinkOf(request.socket);
    if (!uplink || !request.federationAuthenticated) return response.status(404).json({ error: phrase("링크로 연결한 메인만 요청할 수 있습니다.") });
    if (!direct?.settings.enabled) return response.status(409).json({ error: phrase("이 컴퓨터에서 직접 연결을 꺼 두었습니다.") });
    const sdp = request.body?.sdp;
    if (typeof sdp !== "string") return response.status(400).json({ error: phrase("접속 정보가 필요합니다.") });
    uplink.answerDirect(direct.transport, sdp, stunServers(), request.body.visits === true).then((answer) => response.json({ sdp: answer }), (error: Error) => response.status(502).json(errorBody(error)));
  });
  router.get("/federation/settings", requireAdmin, (_request, response) => response.json({ direct: direct?.settings.enabled ?? false }));
  router.put("/federation/settings", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response) => {
    if (typeof request.body?.direct !== "boolean" || !direct) return response.status(400).json({ error: phrase("설정 값을 확인해 주세요.") });
    direct.settings.enabled = request.body.direct;
    direct.links.applySettings();
    if (!request.body.direct) uplinks.closeDirect();
    writeAudit(database, request.authUser!.id, "federation.settings.update", "federation_settings", "1", { direct: request.body.direct });
    response.json({ direct: request.body.direct });
  });
  router.post("/federation/pairings", requireAdmin, requireNonTemporarySession, requireTrustedNetworkOrMfa, (request: AuthenticatedRequest, response, next) => {
    try { response.status(201).json(pairing.createLink(request.authUser!.id)); } catch (error) { next(error); }
  });
  router.get("/federation/uplinks", requireAdmin, (_request, response) => response.json({ uplinks: uplinks.list() }));
  router.post("/federation/uplinks", requireAdmin, requireNonTemporarySession, requireTrustedNetworkOrMfa, (request: AuthenticatedRequest, response, next) => {
    const { link, name } = request.body ?? {};
    const access = parseConnectionAccess(request.body?.access ?? "full");
    if (typeof link !== "string" || link.length > 2_000) return response.status(400).json({ error: phrase("연결 링크를 붙여넣어 주세요.") });
    if (!access) return response.status(400).json({ error: phrase("메인이 할 수 있는 일을 골라 주세요.") });
    void uplinks.connect(link, typeof name === "string" ? name.slice(0, 80) : "", request.authUser!.id, access).then((uplink) => {
      writeAudit(database, request.authUser!.id, "federation.uplink.create", "federation_uplink", uplink.id, { mainUrl: uplink.mainUrl, access });
      response.status(201).json({ uplink });
    }).catch((error) => { log.warn("메인에 연결하지 못했습니다", { reason: error instanceof Error ? error.message : String(error) }); next(error); });
  });
  // 이미 연결한 메인이 할 수 있는 일을 바꾼다. 줄이는 것은 바로, 늘리는 것은 새로 연결할 때처럼 확인하고 한다(#275).
  const guardWidening = (request: Request, response: Response, next: NextFunction): void => {
    if (request.body?.access === "view") next();
    else requireTrustedNetworkOrMfa(request, response, next);
  };
  router.put("/federation/agent-tokens/:id/access", requireAdmin, requireNonTemporarySession, guardWidening, (request: AuthenticatedRequest, response) => {
    const id = String(request.params.id); const access = parseConnectionAccess(request.body?.access);
    if (!access) return response.status(400).json({ error: phrase("메인이 할 수 있는 일을 골라 주세요.") });
    if (!uplinks.setAccess(id, access)) return response.status(404).json({ error: phrase("연결을 찾을 수 없습니다.") });
    writeAudit(database, request.authUser!.id, "federation.access.update", "federation_agent_token", id, { access });
    response.json({ access });
  });
  router.delete("/federation/uplinks/:id", requireAdmin, requireNonTemporarySession, (request: AuthenticatedRequest, response) => {
    const id = String(request.params.id);
    if (!uplinks.remove(id)) return response.status(404).end();
    writeAudit(database, request.authUser!.id, "federation.uplink.delete", "federation_uplink", id);
    response.status(204).end();
  });
  return router;
}

export function createFederationRouter(database: AppDatabase, federation: FederationService, pushEvents?: PushEventJournal, keepaliveOwner?: KeepaliveOwner): Router {
  const router = Router();
  router.get("/federation/ping", (_request, response) => response.json({ protocol: 1 }));
  router.get("/federation/push-events", requireAdmin, (request, response) => {
    if (!pushEvents) return response.status(503).json({ error: phrase("알림 집계가 준비되지 않았습니다.") });
    const raw = Number(request.query.after ?? 0);
    if (!Number.isSafeInteger(raw) || raw < 0) return response.status(400).json({ error: phrase("잘못된 이벤트 위치입니다.") });
    response.json({ latest: pushEvents.latest(), events: pushEvents.list(raw) });
  });
  // 휴대폰 알림에 실린 번호를 연결된 컴퓨터와 그 채팅으로 바꾼다(#155).
  router.get("/federation/chat-links/:link", requireAdmin, requireNonTemporarySession, (request, response) => {
    const link = Number(request.params.link);
    const target = isRemoteChatLink(link) ? resolveRemoteChatLink(database, link) : null;
    if (!target) return response.status(404).json({ error: phrase("연결이 해제됐거나 알 수 없는 채팅입니다.") });
    response.json(target);
  });
  // 메인이 맡은 세션 유지 계정을 받는다. 연결 토큰으로 온 요청만 받는다(#154).
  router.post("/usage/keepalive-owner", requireAdmin, (request: AuthenticatedRequest, response) => {
    if (!request.federationAuthenticated || !keepaliveOwner) return response.status(403).json({ error: phrase("연결된 메인 WAM만 사용할 수 있습니다.") });
    try { keepaliveOwner.accept(request.body?.accounts); } catch (error) { return response.status(400).json(errorBody(error)); }
    response.status(204).end();
  });
  router.post("/federation/agent-tokens", requireAdmin, requireNonTemporarySession, requireTrustedNetworkOrMfa, (request: AuthenticatedRequest, response) => {
    const access = parseConnectionAccess(request.body?.access ?? "full");
    if (!access) return response.status(400).json({ error: phrase("메인이 할 수 있는 일을 골라 주세요.") });
    response.status(201).json({ token: createFederationAgentToken(database, request.authUser!.id, access) });
  });
  router.get("/federation/agent-tokens", requireAdmin, (_request, response) => {
    const tokens = database.prepare("SELECT id, access, created_at, revoked_at FROM federation_agent_tokens ORDER BY created_at DESC").all();
    response.json({ tokens });
  });
  router.delete("/federation/agent-tokens/:id", requireAdmin, requireNonTemporarySession, (request, response) => {
    const changed = database.prepare("UPDATE federation_agent_tokens SET revoked_at = CURRENT_TIMESTAMP WHERE id = ? AND revoked_at IS NULL").run(request.params.id).changes;
    response.status(changed ? 204 : 404).end();
  });
  router.get("/federation/nodes", requireAdmin, (_request, response) => response.json({ nodes: federation.list().map((node) => ({ ...node, direct: federation.isDirect(node.id) })) }));
  router.post("/federation/nodes", requireAdmin, requireNonTemporarySession, requireTrustedNetworkOrMfa, (request: AuthenticatedRequest, response, next) => {
    const { name, url, token } = request.body ?? {};
    if (typeof name !== "string" || typeof url !== "string" || typeof token !== "string") return response.status(400).json({ error: phrase("컴퓨터 이름, WAM 주소, 연결 토큰이 필요합니다.") });
    void federation.add(name, url, token, request.authUser!.id)
      .then((node) => response.status(201).json({ node: { id: node.id, name: node.name, base_url: node.base_url, created_at: node.created_at, updated_at: node.updated_at } }))
      .catch(next);
  });
  router.delete("/federation/nodes/:id", requireAdmin, requireNonTemporarySession, (request, response) => {
    response.status(federation.remove(String(request.params.id)) ? 204 : 404).end();
  });
  // 두 컴퓨터가 사설망으로 이어져 있으면 상대는 모든 중계 요청을 내부망으로 본다. 그래서 이 서버에서 원래 접속자를 기준으로 검사한다(#111).
  // 메인이 직접 부르는 서버 전용 경로는 화면 중계에서 아예 막는다(#396).
  const guardRelayedPath = (request: Request, response: Response, next: NextFunction): void => {
    const path = request.path.replace(/^\/federation\/nodes\/[^/]+\/api(?=\/)/i, "");
    if (isMainOnlyRoute(path)) { response.status(403).json({ error: phrase("연결된 컴퓨터만 쓸 수 있습니다.") }); return; }
    if (requiresTrustedNetworkOrMfa(request.method, path)) requireTrustedNetworkOrMfa(request, response, next);
    else next();
  };
  router.all("/federation/nodes/:id/api/*path", requireAdmin, requireNonTemporarySession, guardRelayedPath, (request: Request, response: Response, next: NextFunction) => {
    const marker = `/api/federation/nodes/${request.params.id}/api`;
    // 다운로드 주소 끝의 파일 이름은 이 서버의 앱만 쓴다. 이름 없는 주소만 아는 예전 버전에도 통하도록 떼고 넘긴다(#103).
    const suffix = request.originalUrl.slice(marker.length)
      .replace(/^(\/projects\/\d+\/(?:files\/download|attachments\/content|chats\/\d+\/artifacts\/content))\/[^/?]+(?=\?|$)/, "$1");
    if (!request.originalUrl.startsWith(marker) || !suffix.startsWith("/")) return response.status(400).json({ error: phrase("원격 API 경로가 올바르지 않습니다.") });
    const idempotencyKey = request.header("idempotency-key");
    const extraHeaders: Record<string, string> = { ...clientNetworkHeaders(request), ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}) };
    const contentType = request.header("content-type") ?? "";
    const isStreamUpload = !["GET", "HEAD"].includes(request.method) && (/^multipart\/form-data\b/i.test(contentType) || /^application\/octet-stream\b/i.test(contentType));
    const pending = isStreamUpload
      ? federation.upload(
          String(request.params.id),
          suffix,
          request,
          {
            ...extraHeaders,
            "content-type": contentType,
            ...(request.header("content-length") ? { "content-length": request.header("content-length")! } : {}),
          },
          5 * 60_000,
          request.method,
        )
      : federation.request(
          String(request.params.id),
          suffix,
          request.method,
          ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
          120_000,
          extraHeaders,
        );
    void pending
      .then((result) => {
        if (result.status >= 300 && result.status < 400) return response.status(502).json({ error: phrase("원격 WAM이 예상치 못한 리다이렉트를 반환했습니다.") });
        // 상대가 막은 이유가 이 서버의 본인 확인이면 여기서 다시 확인하고 보낼 수 있게 중계 응답으로 표시하지 않는다.
        if (result.status === 403 && !(request as AuthenticatedRequest).recentReauth && /"reauthRequired":true/.test(Buffer.from(result.body).toString("utf8"))) return requestReauthentication(response);
        if (result.status >= 400) log.warn("연결된 컴퓨터가 요청 거부", { method: request.method, path: suffix.split("?", 1)[0], status: result.status, error: upstreamError(result.body) });
        response.set("X-WAM-Federation-Upstream", "1");
        if (result.contentDisposition) response.set("Content-Disposition", result.contentDisposition);
        // 원격이 보낸 문서가 이 서버의 화면 권한으로 스크립트를 실행하지 못하게 한다. 원격의 헤더는 믿지 않는다(#176).
        const pdf = /^application\/pdf\b/i.test(result.contentType);
        response.set("Content-Security-Policy", pdf ? RELAYED_PDF_POLICY : RELAYED_CONTENT_POLICY);
        response.status(result.status).type(/script/i.test(result.contentType) ? "text/plain; charset=utf-8" : result.contentType).send(Buffer.from(result.body));
      }).catch(next);
  });
  return router;
}
