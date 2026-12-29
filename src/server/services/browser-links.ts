import crypto from "node:crypto";
import type { AppDatabase } from "../core/database";
import { createToken, hashToken } from "../core/security";
import type { FederationService } from "./federation";

export interface BrowserLink { id: string; name: string; node_id: string | null; project_id: number; created_at: string; last_used_at: string | null }

interface BrowserLinkDependencies {
  database: AppDatabase;
  federation: Pick<FederationService, "get" | "request">;
  // 이 컴퓨터의 브라우저에 넣는다.
  importLocal: (projectId: number, body: unknown) => Promise<void>;
}

const COLUMNS = "id, name, node_id, project_id, created_at, last_used_at";

// 쓰던 브라우저의 확장 프로그램과 프로젝트의 WAM 브라우저를 잇는다(#290).
// 연결 코드로는 정해진 프로젝트에 넣기만 할 수 있고 아무것도 읽어 갈 수 없다.
export class BrowserLinkService {
  constructor(private readonly dependencies: BrowserLinkDependencies) {}

  list(nodeId: string | null, projectId: number): BrowserLink[] {
    return this.dependencies.database.prepare(`SELECT ${COLUMNS} FROM browser_links WHERE node_id IS ? AND project_id = ? ORDER BY created_at DESC`).all(nodeId, projectId) as BrowserLink[];
  }

  create(nodeId: string | null, projectId: number, projectName: string, userId: number): { link: BrowserLink; token: string } {
    const { database, federation } = this.dependencies;
    if (!Number.isInteger(projectId) || projectId < 1) throw new Error("프로젝트를 찾을 수 없습니다.");
    if (nodeId ? !federation.get(nodeId) : !database.prepare("SELECT 1 FROM projects WHERE id = ? AND active = 1").get(projectId)) throw new Error("프로젝트를 찾을 수 없습니다.");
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
    const { database, federation, importLocal } = this.dependencies;
    const link = database.prepare(`SELECT ${COLUMNS} FROM browser_links WHERE token_hash = ?`).get(hashToken(token)) as BrowserLink | undefined;
    if (!link) return null;
    const node = link.node_id ? federation.get(link.node_id) : undefined;
    const kind = (body as { kind?: unknown } | null)?.kind;
    if (kind !== "hello") {
      if (kind !== "site" && kind !== "bookmarks") throw new Error("보낸 내용의 형식이 올바르지 않습니다.");
      if (node) await this.forward(node.id, link.project_id, body);
      else await importLocal(link.project_id, body);
    }
    database.prepare("UPDATE browser_links SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?").run(link.id);
    return { project: link.name, computer: node?.name ?? null };
  }

  private async forward(nodeId: string, projectId: number, body: unknown): Promise<void> {
    const reply = await this.dependencies.federation.request(nodeId, `/projects/${projectId}/browser-import`, "POST", body, 30_000).catch(() => { throw new Error("프로젝트가 있는 컴퓨터에 연결하지 못했습니다. 켜져 있는지 확인해 주세요."); });
    if (reply.status < 300 && reply.contentType.includes("json")) return;
    let reason = "";
    try { reason = String(JSON.parse(Buffer.from(reply.body).toString("utf8")).error ?? ""); } catch { /* 옛 버전은 이 주소를 모른다. */ }
    throw new Error(reason || "프로젝트가 있는 컴퓨터의 WAM을 업데이트해야 로그인을 받을 수 있습니다.");
  }
}
