import { describe, expect, it } from "vitest";
import { mcpForm, mcpSaveBody, savedMcpForm, type McpEdits, type McpForm } from "../src/client/features/tools/mcp-form";

// 도구 목록이 주는 서버 하나
const server = (config: Record<string, unknown>, details: Record<string, unknown> = {}) => ({ name: "docs", status: "active", details: { ...details, config: { type: "stdio", command: "node", args: ["a b"], cwd: "/a", url: "", enabled: true, ...config } } });
// 그 서버를 보고 칸을 고친 것
const edit = (seen: ReturnType<typeof server> | null, values: Partial<McpForm>, before: McpEdits = {}): McpEdits => ({ ...before, ...Object.fromEntries(Object.entries(values).map(([key, to]) => [key, { from: savedMcpForm(seen)[key as keyof McpForm], to }])) });

describe("MCP 편집 폼은 고친 칸만 보내고, 다른 곳에서 바꾼 것을 덮지 않는다 (#398, #399)", () => {
  it("새로고침한 뒤 다른 칸만 고치면, 그 사이 바뀐 칸은 새 값으로 보이고 바꾼 칸으로 보내지 않는다", () => {
    const after = server({ command: "deno" });
    const edits = edit(after, { cwd: "/b" });
    expect(mcpForm(savedMcpForm(after), edits).form).toMatchObject({ command: "deno", cwd: "/b" });
    expect(mcpSaveBody(after, edits)).toMatchObject({ command: "deno", cwd: "/b", args: ["a b"], changed: ["cwd"] });
  });

  it("고치던 칸을 다른 곳에서도 바꿨으면 고친 값을 버리고, 바뀌지 않은 칸은 고치던 값을 둔다", () => {
    const before = server({});
    const edits = edit(before, { command: "bun", cwd: "/b" });
    expect(mcpForm(savedMcpForm(server({ command: "deno" })), edits)).toMatchObject({ form: { command: "deno", cwd: "/b" }, changed: ["cwd"] });
    // 비밀값은 이름이 바뀐 것으로 안다.
    const secrets = edit(server({}, { envKeys: ["TOKEN"] }), { env: '{"TOKEN":"s"}' });
    expect(mcpForm(savedMcpForm(server({}, { envKeys: ["TOKEN"] })), secrets).changed).toEqual(["env"]);
    expect(mcpForm(savedMcpForm(server({}, { envKeys: ["TOKEN", "OTHER"] })), secrets)).toMatchObject({ form: { env: "" }, changed: [] });
  });

  it("저장한 값이 파일에 적히면 고친 칸이 사라지고, 원래 값으로 되돌린 칸은 바꾼 것이 아니다", () => {
    const edits = edit(server({}), { cwd: "/b", enabled: false });
    expect(mcpForm(savedMcpForm(server({ cwd: "/b", enabled: false })), edits)).toMatchObject({ form: { cwd: "/b", enabled: false }, changed: [] });
    expect(mcpSaveBody(server({}), edit(server({}), { cwd: "/a", args: "a b" }))).toMatchObject({ args: ["a b"], changed: [] });
  });

  it("비워 둔 비밀값은 보내지 않고, {}는 지우라고 보낸다", () => {
    const seen = server({}, { envKeys: ["TOKEN"] });
    const body = (env: string) => JSON.parse(JSON.stringify(mcpSaveBody(seen, edit(seen, { env }))));
    expect(body("")).not.toHaveProperty("env");
    expect(body("  ")).toMatchObject({ changed: [] });
    expect(body("{}")).toMatchObject({ env: {}, changed: ["env"] });
    expect(body('{"__proto__":"a","toString":"b"}').env).toEqual(JSON.parse('{"__proto__":"a","toString":"b"}'));
    // 잘못 적었을 때 비밀값의 일부를 오류로 보이지 않는다.
    for (const wrong of ['{"TOKEN":sk-secret}', '["sk-secret"]', '{"TOKEN":1}']) expect(() => body(wrong)).toThrow(/^env는 (?:JSON 객체여야|문자열 key\/value만 지원)/);
  });

  it("새 서버에는 바꾼 칸을 적지 않아 같은 이름의 서버와 섞이지 않는다", () => {
    const body = mcpSaveBody(null, edit(null, { command: "npx", args: " -y  pkg " }));
    expect(body).toMatchObject({ transport: "stdio", command: "npx", args: ["-y", "pkg"], cwd: "", enabled: true });
    expect(body).not.toHaveProperty("changed");
  });
});
