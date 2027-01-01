import crypto from "node:crypto";
import type { AppDatabase } from "../core/database";
import { createToken, hashToken } from "../core/security";
import { withoutOwnLogin } from "./browser-login-import";
import type { FederationService } from "./federation";
import { TextError, replyError } from "../core/text-error";
import { phrase } from "../../shared/i18n";

export interface BrowserLink { id: string; name: string; node_id: string | null; project_id: number; created_at: string; last_used_at: string | null }

interface BrowserLinkDependencies {
  database: AppDatabase;
  federation: Pick<FederationService, "get" | "request">;
  // 이 메인 자신의 주소. 여기 로그인은 어느 컴퓨터로도 보내지 않는다.
  ownUrls: readonly string[];
  // 이 컴퓨터의 브라우저에 넣는다.
  importLocal: (projectId: number, body: unknown) => Promise<void>;
}

const COLUMNS = "id, name, node_id, project_id, created_at, last_used_at";

// 쓰던 브라우저의 확장 프로그램과 프로젝트의 WAM 브라우저를 잇는다(#290).
// 연결 코드로는 정해진 프로젝트에 넣기만 할 수 있고 아무것도 읽어 갈 수 없다.
export class BrowserLinkService {
  // 연결마다 받은 차례대로 하나씩 넣는다. latest는 연결한 브라우저와 사이트마다 마지막으로 받은 요청의 순서다.
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly latest = new Map<string, number>();

  constructor(private readonly dependencies: BrowserLinkDependencies) {}

  list(nodeId: string | null, projectId: number): BrowserLink[] {
    return this.dependencies.database.prepare(`SELECT ${COLUMNS} FROM browser_links WHERE node_id IS ? AND project_id = ? ORDER BY created_at DESC`).all(nodeId, projectId) as BrowserLink[];
  }

  create(nodeId: string | null, projectId: number, projectName: string, userId: number): { link: BrowserLink; token: string } {
    const { database, federation } = this.dependencies;
    if (!Number.isInteger(projectId) || projectId < 1) throw new TextError("프로젝트를 찾을 수 없습니다.");
    if (nodeId ? !federation.get(nodeId) : !database.prepare("SELECT 1 FROM projects WHERE id = ? AND active = 1").get(projectId)) throw new TextError("프로젝트를 찾을 수 없습니다.");
    const token = createToken(32);
    const link = database.prepare(`INSERT INTO browser_links(id, name, token_hash, node_id, project_id, created_by) VALUES (?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`)
      .get(crypto.randomUUID(), projectName.trim().slice(0, 120) || `프로젝트 ${projectId}`, hashToken(token), nodeId, projectId, userId) as BrowserLink;
    return { link, token };
  }

  remove(id: string): boolean {
    return this.dependencies.database.prepare("DELETE FROM browser_links WHERE id = ?").run(id).changes > 0;
  }

  // 확장 프로그램이 보낸 것을 프로젝트가 있는 컴퓨터로 전한다. 코드가 틀리거나 끊긴 연결이면 null이다.
  async receive(token: string, body: unknown): Promise<{ project: string; computer: string | null } | null> {
    const { database, federation } = this.dependencies;
    const link = database.prepare(`SELECT ${COLUMNS} FROM browser_links WHERE token_hash = ?`).get(hashToken(token)) as BrowserLink | undefined;
    if (!link) return null;
    const node = link.node_id ? federation.get(link.node_id) : undefined;
    const kind = (body as { kind?: unknown } | null)?.kind;
    if (kind !== "hello") {
      if (kind !== "site" && kind !== "bookmarks") throw new TextError("보낸 내용의 형식이 올바르지 않습니다.");
      const task = (this.queues.get(link.id) ?? Promise.resolve()).catch(() => undefined).then(() => this.deliver(link, body));
      this.queues.set(link.id, task);
      try { await task; } finally { if (this.queues.get(link.id) === task) this.queues.delete(link.id); }
    }
    database.prepare("UPDATE browser_links SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?").run(link.id);
    return { project: link.name, computer: node?.name ?? null };
  }

  // 앞서 받은 것보다 먼저 보낸 요청이 늦게 왔으면 넣지 않는다. 로그아웃한 뒤에 옛 로그인이 되살아나지 않게 한다.
  // 넣지 않은 것은 성공으로 답하지 않는다. 줄을 서는 사이 연결을 끊었어도 넣지 않는다.
  private async deliver(link: BrowserLink, body: unknown): Promise<void> {
    if (!this.dependencies.database.prepare("SELECT 1 FROM browser_links WHERE id = ?").get(link.id)) throw new TextError("연결이 끊겨 받지 않았습니다. WAM에서 연결 코드를 다시 만들어 주세요.");
    const { site, order, sender, ...rest } = body as { site?: unknown; order?: unknown; sender?: unknown };
    const key = JSON.stringify([link.id, sender, site]);
    if (typeof order === "number") {
      if (order < (this.latest.get(key) ?? 0)) throw new TextError("더 새로운 요청을 이미 받았습니다.");
      this.latest.set(key, order);
    }
    const content = withoutOwnLogin(site === undefined ? rest : { ...rest, site, sender }, this.dependencies.ownUrls);
    if (link.node_id) await this.forward(link.node_id, link.project_id, content);
    else await this.dependencies.importLocal(link.project_id, content);
  }

  private async forward(nodeId: string, projectId: number, body: unknown): Promise<void> {
    const reply = await this.dependencies.federation.request(nodeId, `/projects/${projectId}/browser-import`, "POST", body, 30_000).catch(() => { throw new TextError("프로젝트가 있는 컴퓨터에 연결하지 못했습니다. 켜져 있는지 확인해 주세요."); });
    if (reply.status < 300 && reply.contentType.includes("json")) return;
    let answer: unknown = null;
    try { answer = JSON.parse(Buffer.from(reply.body).toString("utf8")); } catch { /* 옛 버전은 이 주소를 모른다. */ }
    throw replyError(answer, { text: phrase("프로젝트가 있는 컴퓨터의 WAM을 업데이트해야 로그인을 받을 수 있습니다.") });
  }
}
