import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { attachmentUrl, isImagePath, MessageBody } from "../src/client/lib/attachments";

describe("첨부 이미지 판정·URL", () => {
  it("이미지 확장자만 미리보기 대상으로 판정한다", () => {
    expect(isImagePath("shot.png")).toBe(true);
    expect(isImagePath("dir/shot.JPEG")).toBe(true);
    expect(isImagePath("icon.svg")).toBe(false);
    expect(isImagePath("notes.txt")).toBe(false);
    expect(isImagePath("archive.zip")).toBe(false);
  });

  it("채팅 첨부 전용 API URL을 만들고 다운로드 여부를 명시한다", () => {
    expect(attachmentUrl(7, ".web-agent-manager-uploads/12/shot 1.png")).toBe(
      "/api/projects/7/attachments/content/shot%201.png?path=.web-agent-manager-uploads%2F12%2Fshot%201.png",
    );
    expect(attachmentUrl(7, ".web-agent-manager-uploads/12/report.pdf", true)).toBe(
      "/api/projects/7/attachments/content/report.pdf?path=.web-agent-manager-uploads%2F12%2Freport.pdf&download=1",
    );
  });

  it("이미지가 아닌 첨부는 파일 탭 우회 없이 전용 다운로드 링크로 렌더링한다", () => {
    const html = renderToStaticMarkup(React.createElement(MessageBody, {
      content: "[첨부: .web-agent-manager-uploads/12/report.pdf]",
      projectId: 7,
      projectPath: "/home/testuser/web-agent-manager",
      onOpenProjectFile: () => undefined,
    }));
    expect(html).not.toContain('class="project-file-link"');
    expect(html).toContain("/api/projects/7/attachments/content/report.pdf?path=.web-agent-manager-uploads%2F12%2Freport.pdf&amp;download=1");
  });

  it("프로젝트 상대·절대 이미지 첨부를 현재 채팅 작업공간의 미리보기 URL로 렌더링한다", () => {
    const html = renderToStaticMarkup(React.createElement(MessageBody, {
      content: "[첨부: artifacts/relative shot.png]\n[첨부: /home/testuser/web-agent-manager/artifacts/absolute.png]",
      projectId: 7,
      projectPath: "/home/testuser/web-agent-manager",
      chatId: 199,
      onOpenProjectFile: () => undefined,
    }));
    expect(html).toContain("/api/projects/7/files/content/artifacts/relative%20shot.png?chatId=199");
    expect(html).toContain("/api/projects/7/files/content/artifacts/absolute.png?chatId=199");
    expect(html.match(/attachment-thumb-link/g)).toHaveLength(2);
  });

  it("worktree와 공유 프로젝트의 절대 이미지 경로를 모두 현재 채팅 작업공간에서 연다", () => {
    const html = renderToStaticMarkup(React.createElement(MessageBody, {
      content: "![worktree](/tmp/worktrees/chat-9/artifacts/tree.png)\n![shared](/home/testuser/web-agent-manager/artifacts/shared.png)",
      projectId: 7,
      projectPath: "/home/testuser/web-agent-manager",
      workspacePath: "/tmp/worktrees/chat-9",
      chatId: 9,
      onOpenProjectFile: () => undefined,
    }));
    expect(html).toContain("/api/projects/7/files/content/artifacts/tree.png?chatId=9");
    expect(html).toContain("/api/projects/7/files/content/artifacts/shared.png?chatId=9");
  });

  it("프로젝트 밖 절대 첨부 경로는 파일 API로 노출하지 않는다", () => {
    const html = renderToStaticMarkup(React.createElement(MessageBody, {
      content: "[첨부: /etc/secret.png]",
      projectId: 7,
      projectPath: "/home/testuser/web-agent-manager",
      onOpenProjectFile: () => undefined,
    }));
    expect(html).not.toContain("/api/projects/7/files/content");
    expect(html).toContain("[첨부: /etc/secret.png]");
  });

  it("chat: 링크는 onOpenChat이 있을 때만 채팅 이동 링크로 렌더링하고 없으면 새 탭 외부 링크로 남긴다", () => {
    const withHandler = renderToStaticMarkup(React.createElement(MessageBody, {
      content: "[#42 다른 채팅](chat:42)",
      onOpenChat: () => undefined,
    }));
    expect(withHandler).toContain('href="chat:42"');
    expect(withHandler).toContain('class="project-file-link"');

    const withoutHandler = renderToStaticMarkup(React.createElement(MessageBody, {
      content: "[#42 다른 채팅](chat:42)",
    }));
    expect(withoutHandler).toContain('href="chat:42"');
    expect(withoutHandler).toContain('target="_blank"');
    expect(withoutHandler).not.toContain('class="project-file-link"');
  });

  it("파일 미리보기 줄 링크(#L줄번호)는 프로젝트 파일 링크로 인식되어 새 탭이 아닌 파일 탭 이동 링크로 렌더링된다", () => {
    const html = renderToStaticMarkup(React.createElement(MessageBody, {
      content: "[src/client/main.tsx:3](src/client/main.tsx#L3)",
      projectId: 7,
      projectPath: "/home/testuser/web-agent-manager",
      onOpenProjectFile: () => undefined,
    }));
    expect(html).toContain('class="project-file-link"');
    expect(html).toContain('href="src/client/main.tsx#L3"');
    expect(html).not.toContain('target="_blank"');
  });

  it("프로젝트 내부 file:// APK 링크는 urlTransform에서 지워지지 않고 파일 탭 링크와 즉시 다운로드 버튼을 렌더링한다", () => {
    const html = renderToStaticMarkup(React.createElement(MessageBody, {
      content: "[app-build19.apk](file:///home/testuser/web-agent-manager/release/android/app-build19.apk)",
      projectId: 7,
      projectPath: "/home/testuser/web-agent-manager",
      chatId: 19,
      onOpenProjectFile: () => undefined,
    }));
    expect(html).toContain('class="project-file-link"');
    expect(html).toContain('class="project-file-download-link"');
    expect(html).toContain("/api/projects/7/files/download/app-build19.apk?path=release%2Fandroid%2Fapp-build19.apk&amp;chatId=19");
    expect(html).not.toContain("file:///");
  });

  it("프로젝트 밖 file:// 링크는 차단해 raw file:// href를 노출하지 않는다", () => {
    const html = renderToStaticMarkup(React.createElement(MessageBody, {
      content: "[passwd](file:///etc/passwd)",
      projectId: 7,
      projectPath: "/home/testuser/web-agent-manager",
      onOpenProjectFile: () => undefined,
    }));
    expect(html).not.toContain('class="project-file-link"');
    expect(html).not.toContain("file:///");
    expect(html).not.toContain('href=""');
    expect(html).toContain("<span>passwd</span>");
  });

  it("Claude식 인라인 코드와 평문 프로젝트 파일 경로를 파일 탭 링크로 변환하고 코드 블록·외부 링크 내부는 건드리지 않는다", () => {
    const html = renderToStaticMarkup(React.createElement(MessageBody, {
      content: [
        "수정: `src/client/main.tsx:42`, `release/android/app.apk`, `console.log`",
        "평문 경로: release/android/plain.apk",
        "[`src/client/main.tsx`](https://github.com/example/repo/blob/main/src/client/main.tsx)",
        "```bash\ncat src/client/main.tsx\n```",
      ].join("\n\n"),
      projectId: 7,
      projectPath: "/home/testuser/web-agent-manager",
      onOpenProjectFile: () => undefined,
    }));
    expect(html).toContain('<a href="/api/projects/7/files/download/main.tsx?path=src%2Fclient%2Fmain.tsx" class="project-file-link"><code>src/client/main.tsx:42</code></a>');
    expect(html).toContain("/api/projects/7/files/download/app.apk?path=release%2Fandroid%2Fapp.apk");
    expect(html).toContain("/api/projects/7/files/download/plain.apk?path=release%2Fandroid%2Fplain.apk");
    // 일반 식별자 console.log는 링크되지 않는다.
    expect(html).toContain("<code>console.log</code>");
    expect(html).not.toContain("console.log</a>");
    // 외부 링크 안의 인라인 코드는 중첩 <a>를 만들지 않는다.
    expect(html).toContain('<a href="https://github.com/example/repo/blob/main/src/client/main.tsx" target="_blank" rel="noreferrer"><code>src/client/main.tsx</code></a>');
    // 펜스 코드 블록 안의 파일 경로는 링크되지 않는다.
    expect(html).toContain('<code class="language-bash">cat src/client/main.tsx\n</code>');
  });

  it("하위 폴더 Markdown 미리보기(linkBasePath)에서 console.log와 평문 긴 확장자(app.apk.sha256)를 오탐하지 않는다", () => {
    const html = renderToStaticMarkup(React.createElement(MessageBody, {
      content: "로그는 `console.log`로 남기고 체크섬은 release/app.apk.sha256를 비교하며 file:///home/testuser/web-agent-manager/release/app.apk를 받으세요.",
      projectId: 7,
      projectPath: "/home/testuser/web-agent-manager",
      linkBasePath: "docs",
      onOpenProjectFile: () => undefined,
    }));
    expect(html).toContain("<code>console.log</code>");
    expect(html).not.toContain("docs%2Fconsole.log");
    expect(html).toContain("release/app.apk.sha256를");
    expect(html).toContain('href="/api/projects/7/files/download/app.apk?path=release%2Fapp.apk" class="project-file-download-link"');
    expect(html).not.toContain("release%2Fapp.apk%EB%A5%BC");
  });

  it("외부 그림은 불러오지 않고 주소만 보여준다", () => {
    const render = (content: string): string => renderToStaticMarkup(React.createElement(MessageBody, { content, projectId: 7, projectPath: "/workspace/repo", chatId: 1 }));
    for (const source of ["https://evil.example/p.png?d=1", "http://evil.example/p.png", "//evil.example/p.png"]) {
      const html = render(`![그림](${source})`);
      expect(html, source).not.toContain("<img"); expect(html, source).toContain("외부 이미지 열기: 그림 (evil.example)");
    }
    const linked = render("[![배지](https://evil.example/b.svg)](https://example.com)");
    expect(linked).not.toContain("<img"); expect(linked.match(/<a /g)).toHaveLength(1);
  });

  it("현재 Claude·Antigravity 채팅의 허용된 세션 산출물만 전용 읽기/다운로드 링크로 연결하고 타 세션·숨김 경로는 차단한다", () => {
    const claudeHtml = renderToStaticMarkup(React.createElement(MessageBody, {
      content: [
        "목록: `/tmp/claude-0/-home-testuser-web-agent-manager/4e917b75-ea24-4d9f-9a0e-78baa9ce8a04/scratchpad/ui-check/r1-list.png`",
        "다른 세션: `/tmp/claude-0/-home-testuser-web-agent-manager/11111111-2222-3333-4444-555555555555/scratchpad/ui-check/other.png`",
        "일반 tmp: `/tmp/secret.txt`",
      ].join("\n\n"),
      projectId: 7,
      projectPath: "/home/testuser/web-agent-manager",
      chatId: 1332,
      provider: "claude",
      providerSessionId: "4e917b75-ea24-4d9f-9a0e-78baa9ce8a04",
      onOpenProjectFile: () => undefined,
    }));
    expect(claudeHtml).toContain("/api/projects/7/chats/1332/artifacts/content?path=%2Ftmp%2Fclaude-0%2F-home-testuser-web-agent-manager%2F4e917b75-ea24-4d9f-9a0e-78baa9ce8a04%2Fscratchpad%2Fui-check%2Fr1-list.png");
    expect(claudeHtml).toContain("&amp;download=1");
    expect(claudeHtml).not.toContain("other.png&amp;download=1");
    expect(claudeHtml).not.toContain("secret.txt&amp;download=1");

    const agyHtml = renderToStaticMarkup(React.createElement(MessageBody, {
      content: [
        "[report.md](file:///root/.gemini/antigravity-cli/brain/75715824-fa68-46bd-a279-b4d7e9b8cd79/report.md)",
        "[log](file:///root/.gemini/antigravity-cli/brain/75715824-fa68-46bd-a279-b4d7e9b8cd79/.system_generated/logs/transcript.jsonl)",
      ].join("\n\n"),
      projectId: 7,
      projectPath: "/home/testuser/web-agent-manager",
      chatId: 39,
      provider: "antigravity",
      providerSessionId: "75715824-fa68-46bd-a279-b4d7e9b8cd79",
      onOpenProjectFile: () => undefined,
    }));
    expect(agyHtml).toContain("/api/projects/7/chats/39/artifacts/content/report.md?path=%2Froot%2F.gemini%2Fantigravity-cli%2Fbrain%2F75715824-fa68-46bd-a279-b4d7e9b8cd79%2Freport.md&amp;download=1");
    expect(agyHtml).not.toContain("transcript.jsonl");
    expect(agyHtml).toContain("<span>log</span>");

    // 커스텀 TMPDIR 및 Windows 평문 Claude scratchpad 경로도 일관되게 인식한다.
    const customTmpHtml = renderToStaticMarkup(React.createElement(MessageBody, {
      content: "결과: /custom/tmp/claude-1000/-home-testuser-web-agent-manager/4e917b75-ea24-4d9f-9a0e-78baa9ce8a04/scratchpad/shot.png를 확인하세요.",
      projectId: 7,
      projectPath: "/home/testuser/web-agent-manager",
      chatId: 1332,
      provider: "claude",
      providerSessionId: "4e917b75-ea24-4d9f-9a0e-78baa9ce8a04",
      onOpenProjectFile: () => undefined,
    }));
    expect(customTmpHtml).toContain("/api/projects/7/chats/1332/artifacts/content?path=%2Fcustom%2Ftmp%2Fclaude-1000%2F-home-testuser-web-agent-manager%2F4e917b75-ea24-4d9f-9a0e-78baa9ce8a04%2Fscratchpad%2Fshot.png");

    const winHtml = renderToStaticMarkup(React.createElement(MessageBody, {
      content: "결과: C:/Users/test/AppData/Local/Temp/claude-1000/C--Users-test-proj/4e917b75-ea24-4d9f-9a0e-78baa9ce8a04/scratchpad/shot.png",
      projectId: 7,
      projectPath: "C:\\Users\\test\\proj",
      chatId: 1332,
      provider: "claude",
      providerSessionId: "4e917b75-ea24-4d9f-9a0e-78baa9ce8a04",
      onOpenProjectFile: () => undefined,
    }));
    expect(winHtml).toContain("/api/projects/7/chats/1332/artifacts/content?path=C%3A%2FUsers%2Ftest%2FAppData%2FLocal%2FTemp%2Fclaude-1000%2FC--Users-test-proj%2F4e917b75-ea24-4d9f-9a0e-78baa9ce8a04%2Fscratchpad%2Fshot.png");

    // 하위 디렉터리에서 시작된 Claude 세션의 history_file 슬러그도 인식한다.
    const nestedHtml = renderToStaticMarkup(React.createElement(MessageBody, {
      content: "결과: `/tmp/claude-0/-workspace-repo-subdir/4e917b75-ea24-4d9f-9a0e-78baa9ce8a04/scratchpad/shot.png`",
      projectId: 7,
      projectPath: "/workspace/repo",
      chatId: 1332,
      provider: "claude",
      providerSessionId: "4e917b75-ea24-4d9f-9a0e-78baa9ce8a04",
      historyFile: "/root/.claude/projects/-workspace-repo-subdir/4e917b75-ea24-4d9f-9a0e-78baa9ce8a04.jsonl",
      onOpenProjectFile: () => undefined,
    }));
    expect(nestedHtml).toContain("/api/projects/7/chats/1332/artifacts/content?path=%2Ftmp%2Fclaude-0%2F-workspace-repo-subdir%2F4e917b75-ea24-4d9f-9a0e-78baa9ce8a04%2Fscratchpad%2Fshot.png");
    // 이미지 세션 산출물 링크·인라인 코드는 채팅 내 인라인 썸네일 미리보기를 함께 렌더링한다.
    expect(claudeHtml).toContain('class="project-file-ref project-file-ref-image"');
    expect(claudeHtml).toContain('<img src="/api/projects/7/chats/1332/artifacts/content?path=%2Ftmp%2Fclaude-0%2F-home-testuser-web-agent-manager%2F4e917b75-ea24-4d9f-9a0e-78baa9ce8a04%2Fscratchpad%2Fui-check%2Fr1-list.png" alt="r1-list.png"');
  });

  it("프로젝트 이미지 경로 인라인 코드·링크도 인라인 썸네일 미리보기를 렌더링하고 중첩 이미지 링크는 중복 생성하지 않는다", () => {
    const html = renderToStaticMarkup(React.createElement(MessageBody, {
      content: "결과: `artifacts/ui-check.png`\n\n[![중첩](artifacts/nested.png)](artifacts/nested.png)",
      projectId: 7,
      projectPath: "/home/testuser/web-agent-manager",
      chatId: 19,
      onOpenProjectFile: () => undefined,
    }));
    expect(html).toContain('<img src="/api/projects/7/files/content/artifacts/ui-check.png?chatId=19" alt="ui-check.png"');
    // 중첩 이미지 링크 [![중첩](img)](img)는 <img>를 한 번만 렌더링하고 <a> 안에 <button>을 중첩하지 않는다.
    expect(html.match(/artifacts\/nested\.png/g)?.length).toBe(2); // href 1회 + img src 1회
    expect(html).not.toContain("<a href=\"artifacts/nested.png\" class=\"project-file-link\"><button");
  });

  it("단일 물결(~) 범위 표기는 취소선으로 바꾸지 않고 이중 물결(~~)만 취소선으로 렌더링한다", () => {
    const html = renderToStaticMarkup(React.createElement(MessageBody, {
      content: "범위는 10~20분, 30~40분이고 ~~이것만 취소선~~입니다.",
    }));
    expect(html).toContain("10~20분, 30~40분");
    expect(html).not.toContain("<del>20분, 30</del>");
    expect(html).toContain("<del>이것만 취소선</del>");
  });

  it("프로젝트 밖의 이미지는 요청하지 않고 이유와 경로를 보여준다 (#305)", () => {
    const render = (content: string, provider = "codex", projectPath: string | undefined = "/work/shop"): string => renderToStaticMarkup(React.createElement(MessageBody, { content, projectId: 7, projectPath, chatId: 9, provider, providerSessionId: "4e917b75-ea24-4d9f-9a0e-78baa9ce8a04", onOpenProjectFile: () => undefined }));
    for (const provider of ["claude", "codex", "grok", "antigravity"]) for (const [source, shown] of [["/tmp/check.a1/crop-dark.png", "/tmp/check.a1/crop-dark.png"], ["file:///tmp/a%20b.png", "/tmp/a b.png"], ["../other/a.png", "../other/a.png"], ["~/a.png", "~/a.png"], ["C:\\Temp\\a.png", "C:/Temp/a.png"], ["file:///C:/Temp/a.png", "C:/Temp/a.png"]]) {
      const html = render(`![수정된 그래프](${source})`, provider);
      expect(html, source).not.toContain("<img"); expect(html, source).not.toContain("href="); expect(html, source).toContain(`프로젝트 밖의 파일이라 이미지를 열 수 없습니다: 수정된 그래프<code>${shown}</code>`);
    }
    // 링크로 적은 밖의 파일은 지금처럼 글자로만 남고, 프로젝트 안의 이미지는 그대로 보인다.
    expect(render("[그래프](file:///tmp/a.png)")).not.toContain("href=");
    expect(render("![그래프](./monitor/light.png)")).toContain('<img src="/api/projects/7/files/content/monitor/light.png?chatId=9"');
    for (const content of ["![a](C:\\work\\shop\\a.png)", "[a](C:\\work\\shop\\a.png)"]) expect(render(content, "codex", "C:\\work\\shop"), content).toContain("/api/projects/7/files/content/a.png?chatId=9");
    // 프로젝트를 모르는 화면에서는 밖이라고 단정하지 않는다.
    expect(renderToStaticMarkup(React.createElement(MessageBody, { content: "![a](artifacts/a.png)" }))).toContain("여기서는 이미지를 열 수 없습니다");
  });

  it("이미지 주소는 글마다 달라 같은 경로에 다시 만든 이미지를 새로 받고, 올린 첨부는 그대로 둔다 (#317)", () => {
    const render = (imageVersion?: string): string => renderToStaticMarkup(React.createElement(MessageBody, {
      content: `![a](/workspace/repo/shot.png)\n\n[첨부: .web-agent-manager-uploads/199/sample.png]`, projectId: 7, projectPath: "/workspace/repo", chatId: 199, imageVersion,
    }));
    expect(render("step-1")).toContain("/files/content/shot.png?chatId=199&amp;v=step-1");
    expect(render("step-2")).toContain("/files/content/shot.png?chatId=199&amp;v=step-2");
    expect(render("step-1").match(/v=step-1/g)).toHaveLength(1);
    expect(render()).not.toContain("v=");
  });
});
