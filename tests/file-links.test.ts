import { describe, expect, it } from "vitest";
import {
  extractFileLine,
  findPlainTextProjectFiles,
  isDirectDownloadFile,
  projectFileContentUrl,
  projectFileDownloadUrl,
  projectFileFromInlineCode,
  projectFilePathFromHref,
} from "../src/client/lib/file-links";

describe("채팅 프로젝트 파일 링크", () => {
  it("프로젝트 절대 경로와 줄 번호를 상대 파일 경로로 바꾼다", () => {
    expect(projectFilePathFromHref("/home/testuser/web-agent-manager/src/client/main.tsx:403", "/home/testuser/web-agent-manager")).toBe("src/client/main.tsx");
    expect(projectFilePathFromHref("file:///home/testuser/web-agent-manager/README.md:12:3", "/home/testuser/web-agent-manager")).toBe("README.md");
    expect(projectFilePathFromHref("file:///C:/Users/dev/project/src/app.ts#L10-L20", "C:\\Users\\dev\\project")).toBe("src/app.ts");
    expect(extractFileLine("file:///home/testuser/web-agent-manager/README.md#L10-L20")).toBe(10);
    expect(extractFileLine("/home/testuser/web-agent-manager/src/client/main.tsx:403:2")).toBe(403);
  });

  it("프로젝트 상대 경로를 정규화한다", () => {
    expect(projectFilePathFromHref("./src/client/../server/index.ts#L10", "/home/testuser/web-agent-manager")).toBe("src/server/index.ts");
    expect(projectFilePathFromHref("../images/diagram.png", "/home/testuser/web-agent-manager", "docs/guide")).toBe("docs/images/diagram.png");
  });

  it("외부 URL과 프로젝트 밖 절대·상위 경로는 가로채지 않는다", () => {
    expect(projectFilePathFromHref("https://example.com/file.ts", "/home/testuser/web-agent-manager")).toBeNull();
    expect(projectFilePathFromHref("/home/testuser/other/file.ts", "/home/testuser/web-agent-manager")).toBeNull();
    expect(projectFilePathFromHref("file:///etc/passwd", "/home/testuser/web-agent-manager")).toBeNull();
    expect(projectFilePathFromHref("~/deploy.sh", "/home/testuser/web-agent-manager")).toBeNull();
    expect(projectFileFromInlineCode("~/deploy.sh", "/home/testuser/web-agent-manager")).toBeNull();
    expect(projectFilePathFromHref("D:\\other\\file.ts", "C:\\Users\\dev\\project")).toBeNull();
    expect(projectFilePathFromHref("../../etc/passwd", "/home/testuser/web-agent-manager")).toBeNull();
    expect(projectFilePathFromHref("#section", "/home/testuser/web-agent-manager")).toBeNull();
  });

  it("인라인 코드의 프로젝트 파일 경로만 골라내고 일반 식별자·도메인·API 경로는 제외한다", () => {
    const root = "/home/testuser/web-agent-manager";
    expect(projectFileFromInlineCode("src/client/main.tsx:42", root)).toEqual({ path: "src/client/main.tsx", line: 42 });
    expect(projectFileFromInlineCode("release/android/app-build19.apk", root)).toEqual({ path: "release/android/app-build19.apk", line: undefined });
    expect(projectFileFromInlineCode("/home/testuser/web-agent-manager/release/android/app-build19.apk", root)).toEqual({ path: "release/android/app-build19.apk", line: undefined });
    expect(projectFileFromInlineCode("history.md", root)).toEqual({ path: "history.md", line: undefined });
    expect(projectFileFromInlineCode("console.log", root)).toBeNull();
    // 하위 폴더 Markdown 미리보기(relativeTo="docs")에서도 일반 식별자 console.log가 docs/console.log로 오인되지 않는다.
    expect(projectFileFromInlineCode("console.log", root, undefined, "docs")).toBeNull();
    expect(projectFileFromInlineCode("../images/diagram.png", root, undefined, "docs/guide")).toEqual({ path: "docs/images/diagram.png", line: undefined });
    expect(projectFileFromInlineCode("v0.8.1", root)).toBeNull();
    expect(projectFileFromInlineCode("/api/mobile/widget", root)).toBeNull();
    expect(projectFileFromInlineCode("github.com/org/repo/README.md", root)).toBeNull();
    expect(projectFileFromInlineCode("npm run build", root)).toBeNull();
    expect(projectFileFromInlineCode("/etc/passwd", root)).toBeNull();
  });

  it("평문에서 file://·절대·상대 프로젝트 파일 경로를 한국어 조사와 분리하고 긴 확장자 파일명을 자르지 않는다", () => {
    const root = "/home/testuser/web-agent-manager";
    const text = [
      "빌드 결과 /home/testuser/web-agent-manager/release/android/app.apk를 확인하고",
      "file:///home/testuser/web-agent-manager/release/android/app2.apk를 내려받으세요.",
      "src/client/main.tsx:15. 다음 문장.",
      "체크섬 release/app.apk.sha256, dist/app.js.map, src/app.ts.backup, 홈 ~/deploy.sh ~/dir/run.sh, 외부 /etc/secret.png는 잘라내지 않음.",
    ].join(" ");
    const matches = findPlainTextProjectFiles(text, root);
    expect(matches.map((m) => ({ path: m.path, line: m.line, raw: m.raw }))).toEqual([
      { path: "release/android/app.apk", line: undefined, raw: "/home/testuser/web-agent-manager/release/android/app.apk" },
      { path: "release/android/app2.apk", line: undefined, raw: "file:///home/testuser/web-agent-manager/release/android/app2.apk" },
      { path: "src/client/main.tsx", line: 15, raw: "src/client/main.tsx:15" },
    ]);
  });

  it("apk·zip 등 바이너리·설치 파일은 직접 다운로드 대상으로 판별한다", () => {
    expect(isDirectDownloadFile("release/android/app.apk")).toBe(true);
    expect(isDirectDownloadFile("dist/bundle.tar.gz")).toBe(true);
    expect(isDirectDownloadFile("src/client/main.tsx")).toBe(false);
  });

  it("프로젝트 파일 콘텐츠 URL에 경로와 채팅 작업공간을 반영한다", () => {
    expect(projectFileContentUrl(7, "artifacts/검증 화면 (최종).png", 199)).toBe(
      "/api/projects/7/files/content/artifacts/%EA%B2%80%EC%A6%9D%20%ED%99%94%EB%A9%B4%20(%EC%B5%9C%EC%A2%85).png?chatId=199",
    );
  });

  it("프로젝트 파일 다운로드 URL에 전체 경로와 채팅 작업공간을 반영한다", () => {
    expect(projectFileDownloadUrl(7, "artifacts/검증 화면 (최종).png", 199)).toBe(
      "/api/projects/7/files/download/%EA%B2%80%EC%A6%9D%20%ED%99%94%EB%A9%B4%20(%EC%B5%9C%EC%A2%85).png?path=artifacts%2F%EA%B2%80%EC%A6%9D%20%ED%99%94%EB%A9%B4%20(%EC%B5%9C%EC%A2%85).png&chatId=199",
    );
  });
});
