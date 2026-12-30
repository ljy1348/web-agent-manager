import crypto from "node:crypto";
import type { Server } from "node:http";
import os from "node:os";
import { parseConnectionAccess, type ConnectionAccess } from "../../shared/computer-status";
import type { AppDatabase } from "../core/database";
import { hashToken } from "../core/security";
import type { CredentialVault } from "./credential-vault";
import { createFederationAgentToken, normalizeFederationUrl, setFederationTokenAccess, type FederationNode, type FederationService } from "./federation";
import { createKeyPair, deriveTunnelSecrets, formatPairingLink, parsePairingLink, seal, unseal } from "./tunnel-crypto";
import type { MainRoutes } from "./main-route";
import { TunnelUplink, type UplinkState } from "./tunnel-uplink";
import { TextError, replyError } from "../core/text-error";
import { phrase } from "../../shared/i18n";

const PAIRING_TTL_MS = 10 * 60_000;
const MAX_PENDING_PAIRINGS = 20;

interface PendingPairing { privateKey: crypto.KeyObject; publicKey: string; code: string; userId: number; expiresAt: number }
interface UplinkRow { id: string; main_url: string; node_id: string; secret_credential_id: string; agent_token_id: string; access: ConnectionAccess; created_at: string }

// 메인 쪽 짝 맺기. 링크는 한 번만 쓸 수 있고 10분 뒤 사라진다. 서버를 다시 켜면 새로 만들어야 한다(#167).
export class FederationPairingService {
  private readonly pending = new Map<string, PendingPairing>();

  constructor(private readonly federation: FederationService, private readonly publicUrl: string, private readonly now: () => number = Date.now) {}

  createLink(userId: number): { link: string; expiresAt: string } {
    const url = new URL(this.publicUrl);
    if (["localhost", "127.0.0.1", "[::1]", "0.0.0.0"].includes(url.hostname)) {
      throw new TextError("다른 컴퓨터가 접속할 이 WAM의 주소가 설정돼 있지 않습니다. 서버의 PUBLIC_URL을 먼저 설정해주세요.", {}, 409);
    }
    const origin = normalizeFederationUrl(url.origin);
    for (const [id, item] of this.pending) if (item.expiresAt <= this.now()) this.pending.delete(id);
    if (this.pending.size >= MAX_PENDING_PAIRINGS) this.pending.delete(this.pending.keys().next().value!);
    const id = crypto.randomUUID();
    const code = crypto.randomBytes(32).toString("base64url");
    const expiresAt = this.now() + PAIRING_TTL_MS;
    const keys = createKeyPair();
    this.pending.set(id, { ...keys, code, userId, expiresAt });
    return { link: formatPairingLink({ origin, id, publicKey: keys.publicKey, code }), expiresAt: new Date(expiresAt).toISOString() };
  }

  // 링크를 붙여넣은 컴퓨터의 요청을 확인하고 등록한다. 링크를 모르면 봉투를 열 수 없어 여기서 막힌다.
  accept(body: Record<string, unknown> | undefined): { sealed: string; node: FederationNode } {
    const id = typeof body?.id === "string" ? body.id : "";
    const pairing = this.pending.get(id);
    if (!pairing || pairing.expiresAt <= this.now()) { this.pending.delete(id); throw new TextError("연결 링크가 만료됐거나 이미 사용됐습니다. 메인에서 새 링크를 만들어주세요.", {}, 410); }
    if (typeof body?.key !== "string" || typeof body.sealed !== "string" || body.sealed.length > 4_096) throw new TextError("연결 요청 형식이 올바르지 않습니다.");
    let secrets; let hello: Record<string, unknown>;
    try {
      secrets = deriveTunnelSecrets(pairing.privateKey, body.key, pairing.code, [id, body.key, pairing.publicKey]);
      hello = unseal(secrets.box, "pc", body.sealed);
    } catch { throw new TextError("연결 요청을 확인하지 못했습니다.", {}, 403); }
    this.pending.delete(id);
    const node = this.federation.addTunnel(String(hello.name ?? ""), String(hello.agentToken ?? ""), secrets, pairing.userId, parseConnectionAccess(hello.access) ?? "full");
    return { sealed: seal(secrets.box, "main", { nodeId: node.id, name: node.name }), node };
  }
}

// PC 쪽 짝 맺기와 연결 유지. 저장한 메인마다 통로를 하나씩 켜 둔다(#167).
export class FederationUplinkService {
  private readonly uplinks = new Map<string, TunnelUplink>();
  // 메인의 권한을 줄이거나 연결을 해제했을 때 부른다. 이미 열린 실시간 연결을 바로 끊는 데 쓴다.
  onAccessReduced?: () => void;

  constructor(private readonly database: AppDatabase, private readonly vault: CredentialVault, private readonly publicUrl: string, private readonly server: Server, private readonly routes?: MainRoutes) {}

  async start(): Promise<void> {
    for (const row of this.rows()) await this.open(row);
  }

  list(): Array<{ id: string; main_url: string; token_id: string; access: ConnectionAccess; created_at: string; state: UplinkState; error: string | null; direct: boolean }> {
    return this.rows().map((row) => ({ id: row.id, main_url: row.main_url, token_id: row.agent_token_id, access: row.access, created_at: row.created_at, state: this.uplinks.get(row.id)?.state ?? "connecting", error: this.uplinks.get(row.id)?.error ?? null, direct: this.uplinks.get(row.id)?.isDirect ?? false }));
  }

  // 링크로 메인에 이 컴퓨터를 등록한다. 메인에는 이 컴퓨터를 다룰 연결 토큰을 암호화해 넘긴다.
  async connect(input: string, name: string, userId: number, access: ConnectionAccess = "full"): Promise<{ id: string; mainUrl: string; name: string }> {
    const link = parsePairingLink(input);
    const mainUrl = normalizeFederationUrl(link.origin);
    if (mainUrl === new URL(this.publicUrl).origin) throw new TextError("이 링크는 이 컴퓨터에서 만든 것입니다. 연결할 다른 컴퓨터의 WAM에 붙여넣어 주세요.");
    const keys = createKeyPair();
    const secrets = deriveTunnelSecrets(keys.privateKey, link.publicKey, link.code, [link.id, keys.publicKey, link.publicKey]);
    const agentToken = createFederationAgentToken(this.database, userId, access);
    const { id: agentTokenId } = this.database.prepare("SELECT id FROM federation_agent_tokens WHERE token_hash = ?").get(hashToken(agentToken)) as { id: string };
    try {
      const reply = await fetch(`${mainUrl}/api/federation/pair`, {
        method: "POST", headers: { "Content-Type": "application/json" }, redirect: "manual", signal: AbortSignal.timeout(20_000),
        body: JSON.stringify({ id: link.id, key: keys.publicKey, sealed: seal(secrets.box, "pc", { name: name.trim() || os.hostname(), agentToken, access }) }),
      }).catch(() => { throw new TextError("메인 WAM({url})에 접속하지 못했습니다. 인터넷 연결과 메인 상태를 확인해주세요.", { url: mainUrl }, 502); });
      const result = await reply.json().catch(() => null) as { sealed?: string; error?: string } | null;
      if (!reply.ok || !result?.sealed) throw replyError(result, { text: phrase("메인 WAM이 연결을 받지 않았습니다({status}). 메인도 이 기능이 있는 버전인지 확인해주세요."), values: { status: reply.status } }, 502);
      // 메인만 만들 수 있는 응답인지 확인한다. 중간에서 바꿨다면 여기서 실패한다.
      const welcome = unseal(secrets.box, "main", result.sealed);
      const id = crypto.randomUUID();
      this.database.transaction(() => {
        const secretId = this.vault.put("system", id, "federation-uplink", "tunnel", JSON.stringify({ psk: secrets.psk.toString("base64url"), token: secrets.token }));
        this.database.prepare("INSERT INTO federation_uplinks(id, main_url, node_id, secret_credential_id, agent_token_id, created_by) VALUES (?, ?, ?, ?, ?, ?)")
          .run(id, mainUrl, String(welcome.nodeId), secretId, agentTokenId, userId);
      })();
      await this.open(this.rows().find((row) => row.id === id)!);
      return { id, mainUrl, name: String(welcome.name) };
    } catch (error) {
      this.database.prepare("DELETE FROM federation_agent_tokens WHERE id = ?").run(agentTokenId);
      throw error;
    }
  }

  // 메인과의 연결을 끊고, 메인에 넘겼던 연결 토큰도 폐기한다.
  remove(id: string): boolean {
    const row = this.rows().find((item) => item.id === id);
    if (!row) return false;
    this.uplinks.get(id)?.close();
    this.uplinks.delete(id);
    this.database.transaction(() => {
      this.database.prepare("UPDATE federation_agent_tokens SET revoked_at = CURRENT_TIMESTAMP WHERE id = ? AND revoked_at IS NULL").run(row.agent_token_id);
      this.database.prepare("DELETE FROM federation_uplinks WHERE id = ?").run(id);
      this.vault.remove(row.secret_credential_id);
    })();
    this.onAccessReduced?.();
    return true;
  }

  // 메인이 할 수 있는 일을 바꾼다. 줄이면 그 메인과 이미 열어 둔 연결도 바로 닫는다. 다른 메인과의 연결은 그대로 둔다(#275).
  setAccess(tokenId: string, access: ConnectionAccess): boolean {
    if (!setFederationTokenAccess(this.database, tokenId, access)) return false;
    if (access !== "view") return true;
    for (const row of this.rows()) if (row.agent_token_id === tokenId) this.uplinks.get(row.id)?.closeDirect();
    this.onAccessReduced?.();
    return true;
  }

  // 설정을 끄면 메인과의 직접 연결을 닫는다. 연결 자체는 메인 주소를 거쳐 이어진다.
  closeDirect(): void { for (const uplink of this.uplinks.values()) uplink.closeDirect(); }

  close(): void {
    for (const uplink of this.uplinks.values()) uplink.close();
    this.uplinks.clear();
  }

  private rows(): UplinkRow[] {
    return this.database.prepare("SELECT u.*, t.access FROM federation_uplinks u JOIN federation_agent_tokens t ON t.id = u.agent_token_id ORDER BY u.created_at, u.id").all() as UplinkRow[];
  }

  private async open(row: UplinkRow): Promise<void> {
    await this.vault.withSecret(row.secret_credential_id, `federation-uplink:${row.id}`, async (secret) => {
      const { psk, token } = JSON.parse(secret) as { psk: string; token: string };
      const uplink = new TunnelUplink({ mainUrl: row.main_url, nodeId: row.node_id, psk: Buffer.from(psk, "base64url"), token }, this.server, undefined, this.routes);
      this.uplinks.set(row.id, uplink);
      uplink.start();
    });
  }
}
