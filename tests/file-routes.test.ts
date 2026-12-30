import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import type { AppDatabase } from "../src/server/core/database";
import type { AuthenticatedRequest } from "../src/server/core/auth";
import { isAgentControlFile, windowsName } from "../src/server/core/instruction-files";
import { createFileRouter } from "../src/server/routes/file-routes";
import { mode } from "./support/platform";
import { CAN_LINK, linkFolder, NO_FILE_LINK } from "./support/can-link";

let closeServer: (() => Promise<void>) | undefined;

// 테스트용 Express 앱을 띄우고 파일 라우터 의존성을 주입한다.
async function startFileApi(database: AppDatabase, trustedNetwork = true, recentReauth = true, workspaces?: Parameters<typeof createFileRouter>[1]): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use((request: AuthenticatedRequest, _response, next) => {
    request.authUser = { id: 1, username: "admin", role: "admin" };
    request.trustedNetwork = trustedNetwork;
    request.recentReauth = recentReauth;
    next();
  });
  app.use(createFileRouter(database, workspaces));
  app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
    response.status(400).json({ error: error instanceof Error ? error.message : "오류" });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  closeServer = () => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  await closeServer?.();
  closeServer = undefined;
});

describe("파일 API", () => {
  it("채팅의 폴더를 옮긴 뒤에도 예전 그림과 첨부는 원래 폴더에서 찾고, 코드 파일은 찾지 않는다 (#284)", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-moved-"));
    const [original, moved] = ["original", "moved"].map((name) => path.join(base, name));
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
    for (const [folder, name, content] of [[original, "artifacts/old.png", png], [original, "artifacts/both.png", png], [original, ".web-agent-manager-uploads/7/note.txt", "예전 첨부"], [original, "src/a.ts", "다른 브랜치"], [moved, "artifacts/both.png", Buffer.concat([png, Buffer.alloc(4)])], [base, "outside.png", png]] as const) {
      fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
      fs.writeFileSync(path.join(folder, name), content);
    }
    const database = { prepare: () => ({ get: () => ({ path: original }), run: () => ({}) }) } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database, true, true, { workspacePath: () => moved } as never);
    const get = async (name: string) => { const response = await fetch(`${baseUrl}/projects/1/files/${name}${name.includes("?") ? "&" : "?"}chatId=7`); return { status: response.status, body: Buffer.from(await response.arrayBuffer()) }; };
    expect((await get("content/artifacts/old.png")).body.equals(png)).toBe(true);
    // 새 폴더에 있으면 그 파일이 먼저다.
    expect((await get("content/artifacts/both.png")).body).toHaveLength(png.length + 4);
    expect((await get("content/.web-agent-manager-uploads/7/note.txt")).body.toString()).toBe("예전 첨부");
    expect((await get("download?path=artifacts/old.png")).status).toBe(200);
    expect((await get("preview?path=artifacts/old.png")).status).toBe(200);
    for (const name of ["content/src/a.ts", "content/artifacts/none.png", "content/%2e%2e%2foutside.png", "preview?path=../outside.png"]) expect((await get(name)).status, name).toBe(400);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("ZIP 다운로드 요청을 비활성 상태로 거부한다", async () => {
    const baseUrl = await startFileApi({} as AppDatabase);

    const response = await fetch(`${baseUrl}/projects/1/files/archive`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paths: ["src"] }),
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "ZIP 다운로드 기능은 현재 비활성화되어 있습니다." });
  });

  it("텍스트 파일은 내용 미리보기를 반환하고 바이너리는 거부한다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    fs.writeFileSync(path.join(root, "note.txt"), "첫 줄\nsecond line", "utf8");
    fs.writeFileSync(path.join(root, "image.bin"), Buffer.from([0, 1, 2, 3]));
    const database = {
      prepare: () => ({ get: () => ({ path: root }) }),
    } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database);

    const textResponse = await fetch(`${baseUrl}/projects/1/files/preview?path=note.txt`);
    const textPreview = await textResponse.json();
    const binaryResponse = await fetch(`${baseUrl}/projects/1/files/preview?path=image.bin`);
    const binaryPreview = await binaryResponse.json();

    expect(textResponse.status).toBe(200);
    expect(textPreview).toMatchObject({ previewable: true, content: "첫 줄\nsecond line", truncated: false });
    expect(binaryResponse.status).toBe(200);
    expect(binaryPreview).toMatchObject({ previewable: false, reason: "지원하거나 검증할 수 없는 파일 형식입니다." });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.for(["폴더", "파일"])("파일 목록에서 %s 링크를 제외해 외부 대상 메타데이터를 노출하지 않는다", async (kind, { skip }) => {
    skip(kind === "파일" && !CAN_LINK, NO_FILE_LINK);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-outside-"));
    fs.writeFileSync(path.join(root, "visible.txt"), "ok");
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
    if (kind === "파일") fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "linked.txt")); else linkFolder(outside, path.join(root, "linked"));
    const database = {
      prepare: () => ({ get: () => ({ path: root }), run: () => undefined }),
    } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database);

    const response = await fetch(`${baseUrl}/projects/1/files`);
    const data = await response.json();

    expect(data.entries.map((entry: { name: string }) => entry.name)).toEqual(["visible.txt"]);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it("파일 검색은 하위 폴더까지 이름으로 찾되 무거운 디렉터리와 민감 경로는 건너뛴다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    fs.mkdirSync(path.join(root, "src", "client"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "client", "main.tsx"), "");
    fs.mkdirSync(path.join(root, "node_modules", "some-pkg"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", "some-pkg", "main.tsx"), "");
    fs.writeFileSync(path.join(root, ".env"), "TOKEN=secret");
    const database = {
      prepare: () => ({ get: () => ({ path: root }), run: () => undefined }),
    } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database, false);

    const fileMatch = await (await fetch(`${baseUrl}/projects/1/files/search?q=main`)).json();
    expect(fileMatch.matches).toEqual([{ path: "src/client/main.tsx", directory: false }]);

    const folderMatch = await (await fetch(`${baseUrl}/projects/1/files/search?q=client`)).json();
    expect(folderMatch.matches).toEqual([
      { path: "src/client", directory: true },
      { path: "src/client/main.tsx", directory: false },
    ]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("외부망에서는 점 파일과 민감 설정을 숨기고 내부망에서는 모두 보여준다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    fs.mkdirSync(path.join(root, ".vscode"));
    fs.writeFileSync(path.join(root, ".vscode", "settings.json"), "{}");
    fs.writeFileSync(path.join(root, ".env"), "TOKEN=secret");
    fs.writeFileSync(path.join(root, "visible.txt"), "ok");
    const database = {
      prepare: () => ({ get: () => ({ path: root }), run: () => undefined }),
    } as unknown as AppDatabase;

    const externalUrl = await startFileApi(database, false);
    const external = await (await fetch(`${externalUrl}/projects/1/files`)).json();
    expect(external.hiddenFilesVisible).toBe(false);
    expect(external.entries.map((entry: { name: string }) => entry.name)).toEqual(["visible.txt"]);
    expect((await fetch(`${externalUrl}/projects/1/files?path=.vscode`)).status).toBe(400);
    expect((await fetch(`${externalUrl}/projects/1/files/download?path=.env`)).status).toBe(400);
    await closeServer?.();
    closeServer = undefined;

    const internalUrl = await startFileApi(database, true);
    const internal = await (await fetch(`${internalUrl}/projects/1/files`)).json();
    expect(internal.hiddenFilesVisible).toBe(true);
    expect(internal.entries.map((entry: { name: string }) => entry.name)).toEqual([".vscode", ".env", "visible.txt"]);
    const preview = await (await fetch(`${internalUrl}/projects/1/files/preview?path=.env`)).json();
    expect(preview).toMatchObject({ previewable: true, content: "TOKEN=secret" });
    expect((await fetch(`${internalUrl}/projects/1/files/download?path=.env`)).status).toBe(200);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("전용 첨부 API는 채팅과 프로젝트 소유권을 확인하고 일반 숨김 경로 접근과 분리한다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    const uploadDir = path.join(root, ".web-agent-manager-uploads", "41");
    fs.mkdirSync(uploadDir, { recursive: true });
    fs.writeFileSync(path.join(uploadDir, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.writeFileSync(path.join(uploadDir, "note.txt"), "내용");
    const legacyUploadDir = path.join(root, ".myagent-uploads", "41");
    fs.mkdirSync(legacyUploadDir, { recursive: true });
    fs.writeFileSync(path.join(legacyUploadDir, "legacy.txt"), "기존 첨부");
    const database = {
      prepare: (sql: string) => ({
        get: (...values: unknown[]) => sql.includes("FROM chats")
          ? (values[0] === 41 && values[1] === 1 ? { id: 41 } : undefined)
          : { path: root },
        run: () => undefined,
      }),
    } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database, false);

    expect((await fetch(`${baseUrl}/projects/1/files/preview?path=.web-agent-manager-uploads%2F41%2Fnote.txt`)).status).toBe(400);
    const image = await fetch(`${baseUrl}/projects/1/attachments/content?path=.web-agent-manager-uploads%2F41%2Fshot.png`);
    const download = await fetch(`${baseUrl}/projects/1/attachments/content?path=.web-agent-manager-uploads%2F41%2Fnote.txt&download=1`);
    const legacyDownload = await fetch(`${baseUrl}/projects/1/attachments/content?path=.myagent-uploads%2F41%2Flegacy.txt&download=1`);
    const wrongProject = await fetch(`${baseUrl}/projects/2/attachments/content?path=.web-agent-manager-uploads%2F41%2Fshot.png`);

    expect(image.status).toBe(200);
    expect(image.headers.get("content-disposition")).toMatch(/^inline/);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(legacyDownload.status).toBe(200);
    expect(wrongProject.status).toBe(400);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("기존 파일은 명시적 overwrite 없이는 보존하고 요청 시에만 교체한다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    fs.writeFileSync(path.join(root, "note.txt"), "기존 내용");
    const database = {
      prepare: () => ({ get: () => ({ path: root }), run: () => undefined }),
    } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database);
    const form = new FormData();
    form.append("files", new Blob(["새 내용"]), "note.txt");

    const rejected = await fetch(`${baseUrl}/projects/1/files/upload`, { method: "POST", body: form });
    expect(rejected.status).toBe(400);
    expect(fs.readFileSync(path.join(root, "note.txt"), "utf8")).toBe("기존 내용");

    const overwriteForm = new FormData();
    overwriteForm.append("files", new Blob(["새 내용"]), "note.txt");
    const replaced = await fetch(`${baseUrl}/projects/1/files/upload?overwrite=true`, { method: "POST", body: overwriteForm });
    expect(replaced.status).toBe(201);
    expect(fs.readFileSync(path.join(root, "note.txt"), "utf8")).toBe("새 내용");
    fs.rmSync(root, { recursive: true, force: true });
  });

  // #103: 한글 이름이 깨지거나 정해진 이름으로 바뀌지 않아야 한다.
  it("한글 파일 이름을 그대로 저장하고 내려준다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    const stored = "1797904516630_dcd6b7a2_스크린샷 (1).png";
    fs.mkdirSync(path.join(root, ".web-agent-manager-uploads", "41"), { recursive: true });
    fs.writeFileSync(path.join(root, ".web-agent-manager-uploads", "41", stored), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const database = { prepare: () => ({ get: () => ({ id: 41, path: root }), run: () => undefined }) } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database);
    const form = new FormData();
    // macOS는 한글을 자모로 나눠 보내므로 합친 이름으로 저장해야 한다.
    form.append("files", new Blob(["내용"]), "보고서 최종.txt".normalize("NFD"));
    expect((await fetch(`${baseUrl}/projects/1/files/upload`, { method: "POST", body: form })).status).toBe(201);
    expect(fs.readdirSync(root)).toContain("보고서 최종.txt");

    const query = `path=${encodeURIComponent("보고서 최종.txt")}`;
    for (const url of [`files/download?${query}`, `files/download/${encodeURIComponent("보고서 최종.txt")}?${query}`]) {
      const response = await fetch(`${baseUrl}/projects/1/${url}`);
      expect(await response.text()).toBe("내용");
      expect(response.headers.get("content-disposition")).toContain(`filename*=UTF-8''${encodeURIComponent("보고서 최종.txt")}`);
    }
    const attachment = `${baseUrl}/projects/1/attachments/content/a.png?path=${encodeURIComponent(`.web-agent-manager-uploads/41/${stored}`)}`;
    for (const [url, type] of [[attachment, "inline"], [`${attachment}&download=1`, "attachment"]]) {
      const response = await fetch(url!);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-disposition")).toMatch(new RegExp(`^${type}; filename="[^%"]*"; filename\\*=UTF-8''%EC%8A%A4.*%20%281%29\\.png$`));
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("파일이 없는 multipart 업로드를 성공으로 처리하지 않는다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    const database = {
      prepare: () => ({ get: () => ({ path: root }), run: () => undefined }),
    } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database);
    const form = new FormData();

    const response = await fetch(`${baseUrl}/projects/1/files/upload`, { method: "POST", body: form });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "업로드할 파일이 없습니다." });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("Markdown과 HTML은 서로 다른 미리보기 종류로 판정하고 HTML을 sandbox CSP로 제공한다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    fs.writeFileSync(path.join(root, "README.md"), "# 제목\n\n**본문**", "utf8");
    fs.writeFileSync(path.join(root, "page.html"), "<h1>페이지</h1><script>top.location='https://example.com'</script>", "utf8");
    const database = {
      prepare: () => ({ get: () => ({ path: root }), run: () => undefined }),
    } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database);

    const markdown = await (await fetch(`${baseUrl}/projects/1/files/preview?path=README.md`)).json();
    const html = await (await fetch(`${baseUrl}/projects/1/files/preview?path=page.html`)).json();
    const htmlContent = await fetch(`${baseUrl}/projects/1/files/content/page.html`);

    expect(markdown).toMatchObject({ previewable: true, kind: "markdown", content: "# 제목\n\n**본문**" });
    expect(html).toMatchObject({ previewable: true, kind: "html" });
    expect(htmlContent.status).toBe(200);
    expect(htmlContent.headers.get("content-type")).toContain("text/html");
    expect(htmlContent.headers.get("content-security-policy")).toContain("sandbox");
    expect(htmlContent.headers.get("content-security-policy")).toContain("script-src 'none'");
    expect(htmlContent.headers.get("cache-control")).toBe("private, no-store");
    expect(await htmlContent.text()).toContain("<h1>페이지</h1>");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("PDF는 문서로 제공하고 ZIP·EPUB은 압축파일 안내만 허용한다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    fs.writeFileSync(path.join(root, "sample.pdf"), "%PDF-1.7\n1 0 obj\n<<>>\nendobj", "ascii");
    fs.writeFileSync(path.join(root, "fake.pdf"), "<html>not pdf</html>", "utf8");
    const zipHeader = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
    fs.writeFileSync(path.join(root, "book.epub"), zipHeader);
    fs.writeFileSync(path.join(root, "archive.zip"), zipHeader);
    fs.writeFileSync(path.join(root, "fake.zip"), "not zip", "utf8");
    const database = {
      prepare: () => ({ get: () => ({ path: root }), run: () => undefined }),
    } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database);

    const pdf = await (await fetch(`${baseUrl}/projects/1/files/preview?path=sample.pdf`)).json();
    const fakePdf = await (await fetch(`${baseUrl}/projects/1/files/preview?path=fake.pdf`)).json();
    const epub = await (await fetch(`${baseUrl}/projects/1/files/preview?path=book.epub`)).json();
    const archive = await (await fetch(`${baseUrl}/projects/1/files/preview?path=archive.zip`)).json();
    const fakeArchive = await (await fetch(`${baseUrl}/projects/1/files/preview?path=fake.zip`)).json();
    const pdfContent = await fetch(`${baseUrl}/projects/1/files/content/sample.pdf`);
    const archiveContent = await fetch(`${baseUrl}/projects/1/files/content/archive.zip`);

    expect(pdf).toMatchObject({ previewable: true, kind: "pdf" });
    expect(fakePdf).toMatchObject({ previewable: false });
    expect(epub).toMatchObject({ previewable: true, kind: "archive" });
    expect(archive).toMatchObject({ previewable: true, kind: "archive" });
    expect(fakeArchive).toMatchObject({ previewable: false });
    expect(pdfContent.status).toBe(200);
    expect(pdfContent.headers.get("content-type")).toContain("application/pdf");
    expect(archiveContent.status).toBe(400);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("이미지·영상·오디오를 시그니처에 맞는 미디어 미리보기로 분류한다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    fs.writeFileSync(path.join(root, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const mp4 = Buffer.alloc(16);
    mp4.write("ftyp", 4, "ascii");
    fs.writeFileSync(path.join(root, "clip.mp4"), mp4);
    const wav = Buffer.alloc(16);
    wav.write("RIFF", 0, "ascii");
    wav.write("WAVE", 8, "ascii");
    fs.writeFileSync(path.join(root, "sound.wav"), wav);
    const database = {
      prepare: () => ({ get: () => ({ path: root }), run: () => undefined }),
    } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database);

    const image = await (await fetch(`${baseUrl}/projects/1/files/preview?path=shot.png`)).json();
    const video = await (await fetch(`${baseUrl}/projects/1/files/preview?path=clip.mp4`)).json();
    const audio = await (await fetch(`${baseUrl}/projects/1/files/preview?path=sound.wav`)).json();
    const videoContent = await fetch(`${baseUrl}/projects/1/files/content/clip.mp4`);

    expect(image).toMatchObject({ previewable: true, kind: "image" });
    expect(video).toMatchObject({ previewable: true, kind: "video" });
    expect(audio).toMatchObject({ previewable: true, kind: "audio" });
    expect(videoContent.headers.get("content-type")).toContain("video/mp4");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("inline=1이면 Content-Disposition을 inline으로, 없으면 attachment로 응답한다", async () => {
    // 채팅에 첨부된 이미지를 탭했을 때 모바일 브라우저가 다운로드 창을 띄우던 문제의 원인이
    // res.download()이 항상 attachment로 응답하는 것이었다 — inline=1 분기가 실제로 헤더를
    // 바꾸는지 여기서 직접 확인한다. 파일 탭의 진짜 "다운로드" 버튼은 이 파라미터를 안 붙이므로
    // 그 경로(기본값)는 attachment가 그대로 유지돼야 한다.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    fs.writeFileSync(path.join(root, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const database = {
      prepare: () => ({ get: () => ({ path: root }), run: () => undefined }),
    } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database);

    const inlineResponse = await fetch(`${baseUrl}/projects/1/files/download?path=shot.png&inline=1`);
    const attachmentResponse = await fetch(`${baseUrl}/projects/1/files/download?path=shot.png`);

    expect(inlineResponse.status).toBe(200);
    expect(inlineResponse.headers.get("content-disposition")).toMatch(/^inline/);
    expect(attachmentResponse.status).toBe(200);
    expect(attachmentResponse.headers.get("content-disposition")).toMatch(/^attachment/);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("텍스트 파일만 편집 저장을 허용하고 권한과 원본 내용을 보존한다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    fs.writeFileSync(path.join(root, "note.txt"), "이전 내용", { mode: 0o644 });
    fs.writeFileSync(path.join(root, ".env"), "TOKEN=old");
    fs.writeFileSync(path.join(root, "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    fs.mkdirSync(path.join(root, "sub"));
    const database = {
      prepare: () => ({ get: () => ({ path: root }), run: () => undefined }),
    } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database);
    const save = (body: unknown) => fetch(`${baseUrl}/projects/1/files/content`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });

    const text = await save({ path: "note.txt", content: "새 내용" });
    expect(text.status).toBe(200);
    expect(fs.readFileSync(path.join(root, "note.txt"), "utf8")).toBe("새 내용");
    expect(fs.statSync(path.join(root, "note.txt")).mode & 0o777).toEqual(mode(0o644));

    // 내부망에서는 민감 경로도 편집 대상이지만, 이진 파일과 디렉터리는 형식 판정에서 걸러야 한다.
    expect((await save({ path: ".env", content: "TOKEN=new" })).status).toBe(200);
    expect(fs.readFileSync(path.join(root, ".env"), "utf8")).toBe("TOKEN=new");
    const image = await save({ path: "icon.png", content: "덮어쓰기 시도" });
    expect(image.status).toBe(400);
    await expect(image.json()).resolves.toMatchObject({ error: "텍스트 형식이 아닌 파일은 편집할 수 없습니다." });
    expect(fs.readFileSync(path.join(root, "icon.png")).length).toBe(8);
    expect((await save({ path: "sub", content: "폴더 저장 시도" })).status).toBe(400);
    expect((await save({ path: "note.txt" })).status).toBe(400);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("에이전트 지침과 설정 폴더는 최근 본인 확인 없이 저장하거나 올릴 수 없다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    const account = path.join(root, "회사계정"); fs.mkdirSync(account);
    const files = ["CLAUDE.md", "docs/agents.md", "AGENTS.override.md", "GEMINI.md", ".mcp.json", ".claude/settings.json", ".codex/config.toml", ".git/hooks/pre-commit", "회사계정/settings.json",
      // 홈 폴더를 등록했을 때의 CLI·Git·셸 설정과, 작업 폴더에서 저장소 위치를 적은 .git 파일
      ".claude.json", ".gitconfig", ".config/git/config", ".bashrc", ".zshrc", "worktree/.git", ".claude/worktrees/w1/.git"];
    const ordinary = ["src/index.ts", "docs/claude-guide.md", ".claude/worktrees/w1/src/a.ts", "claude.json", "src/.gitignore", ".config/app.json"];
    for (const file of [...files, ...ordinary]) { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), "원래"); }
    const database = { prepare: () => ({ get: () => ({ path: root }), all: () => [{ config_dir: account }], run: () => undefined }) } as unknown as AppDatabase;
    const save = (baseUrl: string, file: string) => fetch(`${baseUrl}/projects/1/files/content`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: file, content: "바뀜" }) });
    const upload = (baseUrl: string, file: string) => { const body = new FormData(); body.append("files", new Blob(["올림"]), path.basename(file)); return fetch(`${baseUrl}/projects/1/files/upload?overwrite=true&path=${encodeURIComponent(path.dirname(file) === "." ? "" : path.dirname(file))}`, { method: "POST", body }); };

    linkFolder(path.join(root, ".claude"), path.join(root, "메모"));

    const stale = await startFileApi(database, true, false);
    expect(isAgentControlFile(path.join(root, "메모", "settings.json"))).toBe(true);
    // 파일 링크는 가리키는 파일의 이름으로 봐야 안다.
    if (CAN_LINK) { fs.symlinkSync(path.join(root, ".claude/settings.json"), path.join(root, "메모.json")); expect(isAgentControlFile(path.join(root, "메모.json"))).toBe(true); expect((await save(stale, "메모.json")).status).toBe(403); }
    // agy는 .agents의 옛 이름 폴더도 읽는다.
    for (const file of [".agent/rules/a.md", "_agents/skills/a/SKILL.md", "_agent/hooks.json", "_AGENTS/mcp_config.json"]) expect(isAgentControlFile(path.join(root, file)), file).toBe(true);
    expect(isAgentControlFile(path.join(root, "src/agents/a.md"))).toBe(false);
    // macOS가 같은 파일로 여는 다른 글자. 아직 없는 파일이라 실제 이름으로는 알 수 없다.
    for (const file of ["AGENTſ.override.md", "CLAUDE.\u200clocal.md", ".mcp.jſon", ".baſhrc", ".gitconﬁg", ".ßh/config", ".ẞh/config", ".ſsh/config", "doc\u212a/AGENTſ.md"]) expect(isAgentControlFile(path.join(root, file)), file).toBe(true);
    for (const file of ["AGENTſ.override.md", ".mcp.jſon", ".gitconﬁg"]) { expect((await upload(stale, file)).status, file).toBe(403); if (fs.existsSync(path.join(root, file))) expect(fs.readFileSync(path.join(root, file), "utf8"), file).toBe("원래"); /* macOS는 원래 있던 파일을 연다. */ }
    for (const file of files) {
      for (const response of [await save(stale, file), await upload(stale, file)]) expect([response.status, await response.json()], file).toEqual([403, expect.objectContaining({ reauthRequired: true })]);
      expect(fs.readFileSync(path.join(root, file), "utf8"), file).toBe("원래");
    }
    for (const file of ordinary) expect([(await save(stale, file)).status, (await upload(stale, file)).status], file).toEqual([200, 201]);
    await closeServer?.();
    const recent = await startFileApi(database, true, true);
    for (const file of files) expect((await save(recent, file)).status, file).toBe(200);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("Windows가 같은 파일로 여는 이름은 같은 이름으로 본다", () => {
    expect([".git.", ".git ", ".claude.json::$DATA", "CLAUDE.md. ."].map((name) => windowsName(name, "win32"))).toEqual([".git", ".git", ".claude.json", "CLAUDE.md"]);
    expect(windowsName(".git.", "linux")).toBe(".git.");
  });

  it("파일·폴더 삭제는 내부망에서만 허용하고 .git 등 민감 경로는 신뢰 네트워크라도 거부한다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    fs.writeFileSync(path.join(root, "note.txt"), "지울 파일");
    fs.mkdirSync(path.join(root, "sub", "nested"), { recursive: true });
    fs.writeFileSync(path.join(root, "sub", "nested", "inner.txt"), "안");
    fs.mkdirSync(path.join(root, ".git"));
    fs.writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/main");
    const database = {
      prepare: () => ({ get: () => ({ path: root }), run: () => undefined }),
    } as unknown as AppDatabase;

    // 외부망(신뢰 네트워크 아님)에서는 삭제 자체가 403.
    const externalUrl = await startFileApi(database, false);
    const externalDelete = await fetch(`${externalUrl}/projects/1/files?path=note.txt`, { method: "DELETE" });
    expect(externalDelete.status).toBe(403);
    expect(fs.existsSync(path.join(root, "note.txt"))).toBe(true);
    await closeServer?.();
    closeServer = undefined;

    // 내부망(신뢰 네트워크)이어도 .git 같은 민감 경로는 삭제 API로 절대 지울 수 없다.
    const internalUrl = await startFileApi(database, true);
    const gitDelete = await fetch(`${internalUrl}/projects/1/files?path=.git`, { method: "DELETE" });
    expect(gitDelete.status).toBe(400);
    expect(fs.existsSync(path.join(root, ".git", "HEAD"))).toBe(true);

    // 일반 파일과 폴더(하위 내용 포함)는 내부망에서 삭제된다.
    const fileDelete = await fetch(`${internalUrl}/projects/1/files?path=note.txt`, { method: "DELETE" });
    expect(fileDelete.status).toBe(204);
    expect(fs.existsSync(path.join(root, "note.txt"))).toBe(false);
    const folderDelete = await fetch(`${internalUrl}/projects/1/files?path=sub`, { method: "DELETE" });
    expect(folderDelete.status).toBe(204);
    expect(fs.existsSync(path.join(root, "sub"))).toBe(false);

    fs.rmSync(root, { recursive: true, force: true });
  });

  it("파일과 폴더를 만들고 이름을 바꾸되, 이미 있는 것과 프로젝트 밖은 건드리지 않는다 (#301)", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-entry-"));
    const accounts = path.join(project, "accounts");
    // 계정 폴더는 링크를 거친 경로로 저장돼 있을 수 있다. 맥의 임시 폴더도 그렇다.
    const linked = `${project}-link`; fs.symlinkSync(project, linked, "junction");
    for (const folder of ["src", "docs", ".git", "accounts/one", "fake/one"]) fs.mkdirSync(path.join(project, folder), { recursive: true });
    for (const [name, content] of [["src/a.ts", "가"], ["src/b.ts", "나"], [".git/HEAD", "ref"], ["fake/one/settings.json", "{}"]]) fs.writeFileSync(path.join(project, name), content);
    if (process.platform !== "win32") fs.symlinkSync(os.tmpdir(), path.join(project, "link"));
    const audits: string[] = [];
    const database = { prepare: (sql: string) => ({ get: () => ({ path: project }), all: () => sql.includes("agent_accounts") ? [{ config_dir: path.join(linked, "accounts", "one") }] : [], run: (...values: unknown[]) => { audits.push(String(values[1])); return {}; } }) } as unknown as AppDatabase;
    const send = async (base: string, name: string, body: unknown) => (await fetch(`${base}/projects/1/files/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status;
    const base = await startFileApi(database, true, false);
    const read = (name: string): string => fs.readFileSync(path.join(project, name), "utf8");

    expect(await send(base, "entry", { path: "src/새 파일.ts" })).toBe(201);
    expect(read("src/새 파일.ts")).toBe("");
    expect(await send(base, "entry", { path: "src/part", directory: true })).toBe(201);
    expect(fs.statSync(path.join(project, "src/part")).isDirectory()).toBe(true);
    for (const name of ["src/a.ts", "src", "../밖.ts", "/etc/밖.ts", "없는폴더/a.ts", "src/", "", "..", ...(process.platform === "win32" ? [] : ["link/밖.ts"])]) expect(await send(base, "entry", { path: name }), name).toBe(400);
    expect(read("src/a.ts")).toBe("가");

    expect(await send(base, "move", { from: "src/a.ts", to: "docs/A 설명.ts" })).toBe(200);
    expect(read("docs/A 설명.ts")).toBe("가");
    expect(fs.existsSync(path.join(project, "src/a.ts"))).toBe(false);
    expect(await send(base, "move", { from: "src/part", to: "docs/part" })).toBe(200);
    for (const [from, to] of [["src/b.ts", "docs/A 설명.ts"], ["src/b.ts", "../b.ts"], ["src/b.ts", "없음/b.ts"], ["src", "src/안쪽"], ["src", "docs"], ["없음.ts", "c.ts"], ["", "c.ts"], [".", "c"], [".git", "git"], ["src", ".git2"]]) expect(await send(base, "move", { from, to }), `${from} → ${to}`).toBe(400);
    expect(read("src/b.ts")).toBe("나");
    expect(read("docs/A 설명.ts")).toBe("가");

    // 지침과 계정 설정은 이름을 바꿔 끼워 넣는 것도 저장과 똑같이 본인 확인이 필요하다.
    for (const [from, to] of [["src/b.ts", "AGENTS.md"], ["accounts", "accounts2"], ["src", "_agents"]]) expect(await send(base, "move", { from, to }), to).toBe(403);
    // 지침이 안쪽 깊이 든 폴더도 마찬가지다. 설치한 패키지에 든 것은 세지 않는다(#303).
    fs.mkdirSync(path.join(project, "docs/part/app"), { recursive: true }); fs.writeFileSync(path.join(project, "docs/part/app/AGENTS.md"), "지침");
    expect(await send(base, "move", { from: "docs/part", to: "src/part" })).toBe(403);
    fs.mkdirSync(path.join(project, "docs/part/node_modules/x"), { recursive: true }); fs.renameSync(path.join(project, "docs/part/app/AGENTS.md"), path.join(project, "docs/part/node_modules/x/AGENTS.md"));
    expect(await send(base, "move", { from: "docs/part", to: "src/part" })).toBe(200);
    audits.pop();
    fs.renameSync(accounts, path.join(project, "moved"));
    expect(await send(base, "move", { from: "fake", to: "accounts" })).toBe(403);
    expect(await send(base, "entry", { path: "CLAUDE.md" })).toBe(403);
    expect(audits).toEqual(["file.create", "file.create", "file.move", "file.move"]);
    fs.unlinkSync(linked); fs.rmSync(project, { recursive: true, force: true });
  });

  it("편집하는 사이 바뀐 파일은 덮어쓰지 않고, 그대로인 파일은 내용을 다시 보내지 않는다 (#301)", async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-conflict-"));
    const file = path.join(project, "a.ts");
    fs.writeFileSync(file, "처음");
    const database = { prepare: () => ({ get: () => ({ path: project }), all: () => [], run: () => ({}) }) } as unknown as AppDatabase;
    const base = await startFileApi(database);
    const preview = async (known = "") => (await fetch(`${base}/projects/1/files/preview?path=a.ts&known=${encodeURIComponent(known)}`)).json();
    const save = async (body: Record<string, unknown>) => (await fetch(`${base}/projects/1/files/content`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "a.ts", ...body }) })).status;
    const opened = await preview();
    expect(opened).toMatchObject({ content: "처음", kind: "text" });
    expect(await preview(opened.modifiedAt)).toEqual({ unchanged: true, modifiedAt: opened.modifiedAt });
    fs.writeFileSync(file, "에이전트가 고침");
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    expect((await preview(opened.modifiedAt)).content).toBe("에이전트가 고침");
    expect(await save({ content: "내 편집", modifiedAt: opened.modifiedAt })).toBe(409);
    expect(fs.readFileSync(file, "utf8")).toBe("에이전트가 고침");
    // 확인하고 덮어쓰거나, 이 값을 모르는 예전 화면이 저장하면 그대로 저장한다.
    expect(await save({ content: "내 편집" })).toBe(200);
    expect(fs.readFileSync(file, "utf8")).toBe("내 편집");
    fs.rmSync(project, { recursive: true, force: true });
  });

  it.for(["폴더", "파일"])("%s 링크로 프로젝트 전체를 지우거나 첨부로 민감한 파일을 읽지 못한다 (#176)", async (kind, { skip }) => {
    skip(kind === "파일" && !CAN_LINK, NO_FILE_LINK);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    fs.writeFileSync(path.join(root, ".env"), "TOKEN=secret");
    fs.mkdirSync(path.join(root, "sub"));
    fs.writeFileSync(path.join(root, "sub", "inner.txt"), "안");
    linkFolder(root, path.join(root, "cleanup"));
    linkFolder(path.join(root, "sub"), path.join(root, "alias"));
    fs.mkdirSync(path.join(root, ".web-agent-manager-uploads", "41"), { recursive: true });
    const attached = path.join(root, ".web-agent-manager-uploads", "41"); fs.mkdirSync(path.join(root, ".ssh")); fs.writeFileSync(path.join(root, ".ssh", "note.txt"), "secret");
    if (kind === "파일") fs.symlinkSync("../../.env", path.join(attached, "note.txt")); else linkFolder(path.join(root, ".ssh"), path.join(attached, "more"));
    const database = { prepare: () => ({ get: () => ({ id: 41, path: root }), run: () => undefined }) } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database, true);
    for (const target of ["cleanup", "alias", "alias/inner.txt"]) {
      expect((await fetch(`${baseUrl}/projects/1/files?path=${encodeURIComponent(target)}`, { method: "DELETE" })).status).toBe(400);
    }
    expect(fs.existsSync(path.join(root, "sub", "inner.txt"))).toBe(true);
    const attachment = await fetch(`${baseUrl}/projects/1/attachments/content?path=${encodeURIComponent(`.web-agent-manager-uploads/41/${kind === "파일" ? "" : "more/"}note.txt`)}&download=1`);
    expect(attachment.status).toBe(400);
    expect(await attachment.text()).not.toContain("secret");
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("외부망에서는 민감 경로 편집을 거부하고 크기 초과 파일도 저장하지 않는다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    fs.writeFileSync(path.join(root, ".env"), "TOKEN=old");
    fs.writeFileSync(path.join(root, "huge.txt"), "가".repeat(200_000));
    const database = {
      prepare: () => ({ get: () => ({ path: root }), run: () => undefined }),
    } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database, false);
    const save = (body: unknown) => fetch(`${baseUrl}/projects/1/files/content`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });

    expect((await save({ path: ".env", content: "TOKEN=new" })).status).toBe(400);
    expect(fs.readFileSync(path.join(root, ".env"), "utf8")).toBe("TOKEN=old");
    // 미리보기가 잘리는 크기의 파일은 편집 화면 내용이 원본 전체가 아니라 저장을 막아야 한다.
    const huge = await save({ path: "huge.txt", content: "짧게 줄임" });
    expect(huge.status).toBe(400);
    await expect(huge.json()).resolves.toMatchObject({ error: "미리보기에서 일부만 읽은 파일은 편집할 수 없습니다." });
    expect(fs.statSync(path.join(root, "huge.txt")).size).toBeGreaterThan(256 * 1024);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.for(["폴더", "파일"])("외부망에서는 %s 링크가 가리키는 실제 민감 파일 다운로드를 거부한다", async (kind, { skip }) => {
    skip(kind === "파일" && !CAN_LINK, NO_FILE_LINK);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    fs.writeFileSync(path.join(root, ".env"), "TOKEN=secret", "utf8");
    fs.mkdirSync(path.join(root, ".ssh")); fs.writeFileSync(path.join(root, ".ssh", "memo.txt"), "TOKEN=secret");
    if (kind === "파일") fs.symlinkSync(path.join(root, ".env"), path.join(root, "public-link")); else linkFolder(path.join(root, ".ssh"), path.join(root, "public"));
    const database = {
      prepare: () => ({ get: () => ({ path: root }), run: () => undefined }),
    } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database, false);

    const response = await fetch(`${baseUrl}/projects/1/files/download?path=${kind === "파일" ? "public-link" : "public/memo.txt"}`);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: expect.stringContaining("접근할 수 없") });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("SVG처럼 active content가 될 수 있는 파일은 inline 미리보기를 거부한다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    fs.writeFileSync(path.join(root, "icon.svg"), "<svg><script>alert(1)</script></svg>", "utf8");
    const database = {
      prepare: () => ({ get: () => ({ path: root }), run: () => undefined }),
    } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database);

    const response = await fetch(`${baseUrl}/projects/1/files/download?path=icon.svg&inline=1`);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "inline 미리보기를 허용하지 않는 파일 형식입니다." });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("이미지 확장자로 위장한 HTML은 inline 미리보기를 거부한다", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-agent-manager-files-"));
    fs.writeFileSync(path.join(root, "fake.png"), "<html><script>alert(1)</script></html>", "utf8");
    const database = {
      prepare: () => ({ get: () => ({ path: root }), run: () => undefined }),
    } as unknown as AppDatabase;
    const baseUrl = await startFileApi(database);

    const response = await fetch(`${baseUrl}/projects/1/files/download?path=fake.png&inline=1`);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "파일 내용이 이미지 형식과 일치하지 않습니다." });
    fs.rmSync(root, { recursive: true, force: true });
  });
});
