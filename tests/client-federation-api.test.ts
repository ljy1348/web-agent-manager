import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, getActiveFederationNode, resolveApiUrl, setActiveFederationNode, setSecurityBlockHandler, uploadFile } from "../src/client/api";
import { attachmentUrl } from "../src/client/lib/attachments";
import { projectFileContentUrl, projectFileDownloadUrl, sessionArtifactUrl } from "../src/client/lib/file-links";

afterEach(() => {
  setSecurityBlockHandler(null);
  vi.unstubAllGlobals();
  setActiveFederationNode(null);
});

describe("클라이언트 활성 컴퓨터 API 경로 분기", () => {
  it("로컬 모드에서는 모든 요청이 기본 /api 경로로 간다", () => {
    setActiveFederationNode(null);
    expect(getActiveFederationNode()).toBeNull();
    expect(resolveApiUrl("/projects")).toBe("/api/projects");
    expect(resolveApiUrl("/chats/5/messages")).toBe("/api/chats/5/messages");
    expect(attachmentUrl(3, ".web-agent-manager-uploads/5/a.png")).toBe("/api/projects/3/attachments/content/a.png?path=.web-agent-manager-uploads%2F5%2Fa.png");
    expect(projectFileContentUrl(3, "src/app.ts", 5)).toBe("/api/projects/3/files/content/src/app.ts?chatId=5");
    expect(projectFileDownloadUrl(3, "src/app.ts", 5)).toBe("/api/projects/3/files/download/app.ts?path=src%2Fapp.ts&chatId=5");
  });

  // #103: 안드로이드 앱은 헤더의 한글 이름을 못 읽으면 주소 끝을 저장할 이름으로 쓴다.
  it("다운로드 주소는 실제 파일 이름으로 끝나고 첨부의 저장용 접두어는 뺀다", () => {
    const lastSegment = (url: string): string => decodeURIComponent(url.split("?")[0]!.split("/").pop()!);
    expect(lastSegment(projectFileDownloadUrl(3, "문서/보고서 최종.pdf"))).toBe("보고서 최종.pdf");
    expect(lastSegment(attachmentUrl(3, ".web-agent-manager-uploads/5/1797904516630_dcd6b7a2_화면.png", true))).toBe("화면.png");
    expect(lastSegment(sessionArtifactUrl(3, 5, "C:\\Temp\\결과.md", true))).toBe("결과.md");
  });

  it("원격 컴퓨터를 선택하면 워크스페이스·파일·첨부 URL이 중계 경로로 바뀌고 허브 전용 경로는 로컬에 남는다", () => {
    setActiveFederationNode("node-win-1");
    expect(getActiveFederationNode()).toBe("node-win-1");
    expect(resolveApiUrl("/projects")).toBe("/api/federation/nodes/node-win-1/api/projects");
    expect(resolveApiUrl("/chats/5/messages")).toBe("/api/federation/nodes/node-win-1/api/chats/5/messages");
    expect(resolveApiUrl("/models/claude")).toBe("/api/federation/nodes/node-win-1/api/models/claude");
    expect(resolveApiUrl("/usage/claude/reset-credit/redeem")).toBe("/api/federation/nodes/node-win-1/api/usage/claude/reset-credit/redeem");
    expect(attachmentUrl(3, ".web-agent-manager-uploads/5/a.png")).toBe("/api/federation/nodes/node-win-1/api/projects/3/attachments/content/a.png?path=.web-agent-manager-uploads%2F5%2Fa.png");
    expect(projectFileContentUrl(3, "src/app.ts", 5)).toBe("/api/federation/nodes/node-win-1/api/projects/3/files/content/src/app.ts?chatId=5");
    expect(projectFileDownloadUrl(3, "src/app.ts", 5)).toBe("/api/federation/nodes/node-win-1/api/projects/3/files/download/app.ts?path=src%2Fapp.ts&chatId=5");

    // 허브 인증·연결 관리·관리자 전용 경로는 원격 선택 중에도 로컬로 유지된다.
    for (const localOnly of ["/auth/me", "/auth/last-session", "/federation/nodes", "/admin/idle-chat-settings", "/mobile/push", "/logs/client"]) {
      expect(resolveApiUrl(localOnly)).toBe(`/api${localOnly}`);
    }
  });
});

// 정한 응답을 차례로 돌려주는 가짜 XMLHttpRequest
function stubUploads(replies: Array<{ status: number; body: unknown; upstream?: boolean }>): { events: string[]; sent: string[] } {
  const events: string[] = [];
  const sent: string[] = [];
  vi.stubGlobal("window", { dispatchEvent: (event: Event) => { events.push(event.type); return true; } });
  vi.stubGlobal("XMLHttpRequest", class {
    upload = {}; status = 0; responseText = ""; onload: () => void = () => undefined; upstream = false;
    open(_method: string, url: string): void { sent.push(url); }
    setRequestHeader(): void { /* 헤더는 보지 않는다 */ }
    getResponseHeader(name: string): string | null { return name === "x-wam-federation-upstream" && this.upstream ? "1" : null; }
    send(): void {
      const reply = replies[sent.length - 1]!;
      Object.assign(this, { status: reply.status, responseText: JSON.stringify(reply.body), upstream: !!reply.upstream });
      queueMicrotask(() => this.onload());
    }
  });
  return { events, sent };
}

describe("파일 올리기의 실패 처리", () => {
  it("연결이 풀린 다른 컴퓨터가 401로 답해도 메인은 로그아웃되지 않는다", async () => {
    const { events } = stubUploads([{ status: 401, body: { error: "로그인이 필요합니다." }, upstream: true }]);
    await expect(uploadFile("/chats/1/attachments", new FormData(), undefined, "mac")).rejects.toMatchObject({ status: 401, upstream: true });
    expect(events).toEqual([]);
  });

  it("메인이 직접 401로 답하면 로그인 화면으로 보낸다", async () => {
    const { events } = stubUploads([{ status: 401, body: { error: "로그인이 필요합니다." } }]);
    await expect(uploadFile("/chats/1/attachments", new FormData(), undefined, null)).rejects.toBeInstanceOf(ApiError);
    expect(events).toEqual(["web-agent-manager:authentication-required"]);
  });

  it("본인 확인이 필요하면 확인한 뒤 한 번만 다시 올린다", async () => {
    const blocked = { status: 403, body: { error: "본인 확인이 필요합니다.", reauthRequired: true } };
    setSecurityBlockHandler(async () => true);
    const first = stubUploads([blocked, { status: 200, body: { uploads: [1] } }]);
    await expect(uploadFile("/chats/1/attachments", new FormData(), undefined, null)).resolves.toEqual({ uploads: [1] });
    expect(first.sent).toHaveLength(2);
    const second = stubUploads([blocked, blocked]);
    await expect(uploadFile("/chats/1/attachments", new FormData(), undefined, null)).rejects.toMatchObject({ status: 403 });
    expect(second.sent).toHaveLength(2);
  });
});
