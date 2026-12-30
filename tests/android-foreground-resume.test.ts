import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

function source(relative: string): string {
  return fs.readFileSync(path.resolve(relative), "utf8");
}

// MainActivity가 주입하는 복귀 스크립트를 소스에서 그대로 꺼내 실행한다.
function androidResumeScript(): string {
  const java = source("android/app/src/main/java/com/webagentmanager/android/MainActivity.java");
  const match = java.match(/FOREGROUND_RESUME_SCRIPT\s*=\s*"((?:\\.|[^"\\])*)"/);
  if (!match) throw new Error("FOREGROUND_RESUME_SCRIPT 상수가 없습니다.");
  return JSON.parse(`"${match[1]}"`);
}

type ForegroundResume = {
  resume: () => void;
  handleVisibility: () => void;
  dispose: () => void;
};

// main.tsx의 createForegroundResume를 타입 제거 후 같은 구현으로 로드한다.
function loadCreateForegroundResume(globals: { window: object; document: { visibilityState: string } }) {
  const text = source("src/client/main.tsx");
  const start = text.indexOf("function createForegroundResume(");
  const end = text.indexOf("// end createForegroundResume");
  if (start < 0 || end < 0) throw new Error("createForegroundResume 함수를 찾지 못했습니다.");
  const js = stripTypeScriptTypes(text.slice(start, end));
  const sandbox = {
    window: globals.window,
    document: globals.document,
    Date,
    createForegroundResume: undefined as undefined | ((options: {
      refresh: () => void;
      recoverSocket: () => void;
    }) => ForegroundResume),
  };
  vm.runInNewContext(`${js}\nthis.createForegroundResume = createForegroundResume;`, sandbox);
  if (!sandbox.createForegroundResume) throw new Error("createForegroundResume를 실행하지 못했습니다.");
  return sandbox.createForegroundResume;
}

describe("Android 화면 멈춤 방지 (#203)", () => {
  it("창이 포커스를 얻으면 멈춘 WebView를 다시 켠다", () => {
    const java = source("android/app/src/main/java/com/webagentmanager/android/MainActivity.java");
    const body = java.match(/public void onWindowFocusChanged\(boolean hasFocus\) \{([\s\S]*?)\n    \}/)?.[1] ?? "";
    expect(body).toMatch(/if \(!hasFocus \|\| webView == null\) return;\s+webView\.resumeTimers\(\);\s+webView\.onResume\(\);/);
  });
});

describe("Android 복귀 스크립트", () => {
  it("훅이 없으면 예외 없이 넘어간다", () => {
    expect(() => vm.runInNewContext(androidResumeScript(), { window: {} })).not.toThrow();
  });

  it("훅이 함수가 아니어도 예외 없이 넘어간다", () => {
    expect(() => vm.runInNewContext(androidResumeScript(), { window: { __webAgentManagerResume__: 1 } })).not.toThrow();
  });

  it("훅이 있으면 호출한다", () => {
    const resume = vi.fn();
    vm.runInNewContext(androidResumeScript(), { window: { __webAgentManagerResume__: resume } });
    expect(resume).toHaveBeenCalledTimes(1);
  });
});

describe("웹 복귀 훅", () => {
  function boot(visibilityState: "visible" | "hidden" = "visible") {
    const windowObj: { __webAgentManagerResume__?: () => void } = {};
    const documentObj = { visibilityState };
    const createForegroundResume = loadCreateForegroundResume({ window: windowObj, document: documentObj });
    const refresh = vi.fn();
    const recoverSocket = vi.fn();
    const ctl = createForegroundResume({
      refresh,
      recoverSocket,
    });
    return { windowObj, documentObj, refresh, recoverSocket, ctl };
  }

  // 잇달아 온 복구를 하나로 합치는 것은 연결 관리자가 한다(websocket-connection-manager.test.ts).
  it("훅과 visibilitychange가 오면 재조회하고 연결 복구를 맡긴다", () => {
    const ctx = boot("visible");
    ctx.windowObj.__webAgentManagerResume__?.();
    ctx.ctl.handleVisibility();
    expect(ctx.refresh).toHaveBeenCalledTimes(2);
    expect(ctx.recoverSocket).toHaveBeenCalledTimes(2);
  });

  it("숨김 상태의 visibilitychange는 재조회하지 않지만 훅은 숨김이어도 재조회한다", () => {
    const hidden = boot("hidden");
    hidden.ctl.handleVisibility();
    expect(hidden.refresh).not.toHaveBeenCalled();
    hidden.windowObj.__webAgentManagerResume__?.();
    expect(hidden.refresh).toHaveBeenCalledTimes(1);
  });

  it("정리하면 훅이 사라져 Android 스크립트가 안전하다", () => {
    const ctx = boot();
    ctx.ctl.dispose();
    expect(ctx.windowObj.__webAgentManagerResume__).toBeUndefined();
    expect(() => vm.runInNewContext(androidResumeScript(), { window: ctx.windowObj })).not.toThrow();
  });
});

describe("복귀 경로 배선", () => {
  it("웹 클라이언트가 훅과 visibilitychange를 같은 함수에 연결한다", () => {
    const text = source("src/client/main.tsx");
    expect(text).toContain("window.__webAgentManagerResume__ = resume");
    expect(text).toContain("createForegroundResume");
    expect(text).toContain("foregroundResume.handleVisibility");
    expect(text).toContain("foregroundResume.dispose");
    expect(text).not.toMatch(/function handleVisibility\(\): void \{\n      if \(document\.visibilityState !== "visible"\) return;\n      void loadCore\(\)/);
  });

  it("MainActivity가 WebView 생명주기와 복귀 훅을 전달한다", () => {
    const java = source("android/app/src/main/java/com/webagentmanager/android/MainActivity.java");
    expect(java).toContain("webView.onPause()");
    expect(java).toContain("webView.pauseTimers()");
    expect(java).toContain("webView.onResume()");
    expect(java).toContain("webView.resumeTimers()");
    expect(java).toContain("evaluateJavascript(FOREGROUND_RESUME_SCRIPT");
    expect(java).toContain("if (webView == null) return");
    expect(java).toContain("webView = null");
    expect(java).toContain("__webAgentManagerResume__");
  });
});
