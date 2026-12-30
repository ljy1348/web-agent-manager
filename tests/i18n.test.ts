import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { fillText, isLocalizedText, joinTexts, phrase, pickLanguage, plainText, translate, type Catalog, type Translation } from "../src/shared/i18n";
import en from "../src/shared/locales/en";
import ja from "../src/shared/locales/ja";
import zhCN from "../src/shared/locales/zh-CN";
import { errorBody, errorValue, replyError, replyReason, savedText, storedDetail, TextError } from "../src/server/core/text-error";
import { resolveLanguage, serverLabel, serverLabels, serverText, t, tLabel } from "../src/client/lib/i18n";
import { intervalLabel, weekdayLabel } from "../src/client/lib/schedules";
import { withNodes } from "../src/client/lib/text-nodes";

const ROOT = path.resolve(import.meta.dirname, "..");
const CATALOGS: Record<string, Catalog> = { en, ja, "zh-CN": zhCN };
const HANGUL = /[가-힣]/;
// 화면 코드는 모두 옮겼다. t를 가져오지 않은 파일도 직접 쓴 한국어를 찾는다.
const SCREEN = path.join("src/client", path.sep);
// 화면 글이 아닌 것: 메시지에 넣어 서버가 읽는 첨부 표시와, 파일 이름을 찾는 정규식의 글자 범위
const NOT_SCREEN_TEXT = /^\[첨부: $|가-힣/g;

function sources(folder: string): string[] {
  return fs.readdirSync(path.join(ROOT, folder), { recursive: true, encoding: "utf8" })
    .filter((name) => /\.tsx?$/.test(name)).map((name) => path.join(folder, name));
}

// TextError와 그것을 이어받은 오류. 이 오류들의 첫 값은 번역할 문구다.
const TEXT_ERRORS = new Set(["TextError", ...sources("src/server").flatMap((file) => [...fs.readFileSync(path.join(ROOT, file), "utf8").matchAll(/class (\w+) extends TextError\b/g)].map((match) => match[1]))]);

// 코드에서 번역할 문구(t, phrase, TextError의 첫 값)와, 화면 코드에 직접 쓴 한국어를 찾는다.
function scan(file: string, text = fs.readFileSync(path.join(ROOT, file), "utf8")): { used: string[]; problems: string[] } {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const translates = source.statements.some((node) => ts.isImportDeclaration(node) && /(?:^|\/)i18n$/.test((node.moduleSpecifier as ts.StringLiteral).text)
    && !!node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings) && node.importClause.namedBindings.elements.some((item) => item.name.text === "t"));
  const route = file.startsWith(path.join("src/server/routes", path.sep));
  const used: string[] = [];
  const problems: string[] = [];
  const at = (node: ts.Node): string => `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  const visit = (node: ts.Node): void => {
    const callee = ts.isCallExpression(node) || ts.isNewExpression(node) ? node.expression.getText() : "";
    if ((ts.isCallExpression(node) && ((callee === "t" && translates) || callee === "phrase")) || (ts.isNewExpression(node) && TEXT_ERRORS.has(callee))) {
      const [first, ...rest] = (node as ts.CallExpression | ts.NewExpression).arguments ?? [];
      if (first && ts.isStringLiteralLike(first)) used.push(first.text);
      else problems.push(`${at(node)} 번역할 문구는 값을 끼우지 않은 문장이어야 합니다`);
      rest.forEach(visit);
      return;
    }
    // 개발자가 보는 콘솔과 서버 기록은 번역하지 않는다.
    if (/^(?:console|log)\.|^logChatTrace$/.test(callee)) return;
    // 라우트가 새로 만드는 오류는 모두 화면에 보인다. 번역할 수 있는 오류나 표시한 문구로 만든다.
    if (route && callee === "Error" && HANGUL.test(node.getText())) problems.push(`${at(node)} new TextError로 만들어야 번역됩니다`);
    if (route && ts.isPropertyAssignment(node) && node.name.getText() === "error" && (ts.isStringLiteralLike(node.initializer) || ts.isTemplateExpression(node.initializer)) && HANGUL.test(node.initializer.getText())) problems.push(`${at(node)} 응답의 error는 phrase나 errorBody로 만들어야 번역됩니다`);
    if (file.startsWith(SCREEN) && (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) || ts.isJsxText(node)) && HANGUL.test(node.text.replace(NOT_SCREEN_TEXT, ""))) problems.push(`${at(node)} 직접 쓴 한국어: ${node.text.trim()}`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { used, problems };
}

const forms = (entry: Translation): string[] => (typeof entry === "string" ? [entry] : [entry.one, entry.other]);
const slots = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

const scans = [...sources("src/client"), ...sources("src/server"), ...sources("src/shared")].filter((file) => !file.includes(`${path.sep}locales${path.sep}`)).map((file) => scan(file));

describe("여러 언어 바탕(#280)", () => {
  it("코드에서 쓰는 모든 문구가 세 언어에 있고, 안 쓰는 번역은 남지 않는다", () => {
    const used = [...new Set(scans.flatMap((item) => item.used))].sort();
    expect(used.length).toBeGreaterThan(10);
    for (const [name, catalog] of Object.entries(CATALOGS)) {
      expect(Object.keys(catalog).sort(), name).toEqual(used);
    }
  });

  it("번역에 빈 문장, 남은 한국어, 빠지거나 틀린 값 자리가 없다", () => {
    for (const [name, catalog] of Object.entries(CATALOGS)) {
      for (const [text, entry] of Object.entries(catalog)) {
        for (const form of forms(entry)) {
          expect(form.trim(), `${name}: ${text}`).not.toBe("");
          expect(form, `${name}: ${text}`).not.toMatch(HANGUL);
          expect(slots(form), `${name}: ${text}`).toEqual(slots(text));
        }
      }
    }
  });

  it("화면 코드에는 한국어를 직접 쓰지 않는다", () => {
    expect(scans.flatMap((item) => item.problems)).toEqual([]);
  });

  it("직접 쓴 한국어와 값을 끼운 문구를 검사가 실제로 찾는다", () => {
    const code = 'import { t } from "./lib/i18n";\nconst a = <p title="제목">본문 {t("저장")}</p>;\nconst b = `파일 ${n}개`;\nt(`파일 ${n}개`);\nconsole.warn("기록");';
    const result = scan(path.join("src/client", "sample.tsx"), code);
    expect(result.used).toEqual(["저장"]);
    expect(result.problems).toHaveLength(5);
    // t를 가져오지 않은 파일도 본다. 이때 t는 번역 함수가 아니어서 그 안의 글도 직접 쓴 것이다.
    expect(scan(path.join("src/client", "sample.tsx"), code.replace(/^.*\n/, "")).problems).toHaveLength(7);
    expect(scan("src/server/sample.ts", 'const a = "본문";').problems).toEqual([]);
    expect(scan(path.join("src/client", "sample.ts"), "const a = `[첨부: ${b}]`; const c = `[A-Z가-힣]+`;").problems).toEqual([]);
    expect(scan("shared.ts", 'const a = phrase("쉬움"); const b = "그대로";')).toEqual({ used: ["쉬움"], problems: [] });
  });

  it("라우트가 번역할 수 없는 오류를 새로 만들면 찾고, 이어받은 오류의 문구도 센다", () => {
    const route = path.join("src/server/routes", "sample.ts");
    const code = 'throw new Error("없습니다"); response.json({ error: "안 됩니다" }); response.json({ error: `안 됩니다 ${n}` });';
    expect(scan(route, code).problems).toHaveLength(3);
    expect(scan(path.join("src/server/services", "sample.ts"), code).problems).toEqual([]);
    expect(scan(route, 'throw new TextError("없습니다"); response.json({ error: phrase("안 됩니다") }); throw new Error("English");')).toEqual({ used: ["없습니다", "안 됩니다"], problems: [] });
    expect(scan("sample.ts", 'new PromptDeliveryUnknownError("모릅니다", hash);').used).toEqual(["모릅니다"]);
  });

  it("뜻이 다른 같은 말은 || 뒤에 뜻을 적어 나누고, 한국어 화면에는 앞부분만 보인다", () => {
    expect(t("삭제||파일 상태")).toBe("삭제");
    expect([en["삭제"], en["삭제||파일 상태"], en["수정||바꾼 날짜"]]).toEqual(["Delete", "Deleted", "Modified"]);
    // 번역이 없어도 뜻풀이가 화면에 나오지 않는다.
    expect(t("없는 문구||설명")).toBe("없는 문구");
    expect(tLabel("보통")).toBe("보통");
    expect(tLabel({ text: "{tool} 전체", values: { tool: "Bash" } })).toBe("Bash 전체");
  });

  it("번역한 문장의 자리에 화면 요소를 순서와 상관없이 넣는다", () => {
    const html = (text: string): string => renderToStaticMarkup(createElement("p", null, withNodes(text, { link: createElement("a", null, "L"), scope: "S" })));
    expect(html("{link}에서 {scope}을 고릅니다")).toBe("<p><a>L</a>에서 S을 고릅니다</p>");
    expect(html("Choose {scope} in {link}.")).toBe("<p>Choose S in <a>L</a>.</p>");
  });

  it("예약 간격과 시각은 한국어 화면에서 전과 같은 글이다", () => {
    expect([1, 3, 6].map((day) => weekdayLabel(day, "short"))).toEqual(["월", "수", "토"]);
    expect(weekdayLabel(0, "long")).toBe("일요일");
    expect([15, 60, 1_440].map(intervalLabel)).toEqual(["15분", "1시간", "1일"]);
  });

  it("브라우저 언어 순서에서 지원하는 첫 언어를 고르고, 없으면 영어다", () => {
    expect(pickLanguage(["ko-KR", "en-US"])).toBe("ko");
    expect(pickLanguage(["fr-FR", "ja"])).toBe("ja");
    expect(pickLanguage(["zh-CN"])).toBe("zh-CN");
    expect(pickLanguage(["zh-Hans-SG"])).toBe("zh-CN");
    expect(pickLanguage(["zh-TW", "ja-JP"])).toBe("ja");
    expect(pickLanguage(["zh-Hant-HK"])).toBe("en");
    expect(pickLanguage(["de"])).toBe("en");
    expect(pickLanguage([])).toBe("en");
  });

  it("고른 언어가 먼저이고, 번역이 끝나기 전에는 고르지 않은 사람에게 한국어를 보인다", () => {
    expect(resolveLanguage("ja", ["en-US"], false)).toBe("ja");
    expect(resolveLanguage("auto", ["en-US"], false)).toBe("ko");
    expect(resolveLanguage("auto", ["en-US"], true)).toBe("en");
  });

  it("값을 넣고, 영어는 수에 맞는 모양을 고르고, 번역이 없으면 한국어로 보인다", () => {
    expect(translate(en, "en", "{count}시간째", { count: 1 })).toBe("1 hour");
    expect(translate(en, "en", "{count}시간째", { count: 2 })).toBe("2 hours");
    expect(translate(ja, "ja", "{count}시간째", { count: 1 })).toBe("1時間経過");
    expect(translate(en, "en", "없는 문구 {name}", { name: "a" })).toBe("없는 문구 a");
    expect(translate(en, "en", "constructor")).toBe("constructor");
    // 값에 든 중괄호는 다시 바꾸지 않는다.
    expect(fillText("{name} {missing}", { name: "{missing}" })).toBe("{missing} {missing}");
    expect(t("계정 {id}", { id: 3 })).toBe("계정 3");
  });

  it("서버 오류는 옛 화면이 읽는 문장과 번역용 틀을 함께 보낸다", () => {
    const error = new TextError("파일 {count}개를 찾지 못했습니다", { count: 2 }, 404);
    expect(error).toMatchObject({ message: "파일 2개를 찾지 못했습니다", statusCode: 404 });
    expect(errorBody(error)).toEqual({ error: "파일 2개를 찾지 못했습니다", errorText: { text: "파일 {count}개를 찾지 못했습니다", values: { count: 2 } } });
    expect(errorBody(new Error("그대로"))).toEqual({ error: "그대로" });
    expect(errorBody("문자열")).toEqual({ error: "서버 오류가 발생했습니다." });
  });

  it("옛 버전이나 모양이 틀린 응답은 받은 문장을 그대로 보인다", () => {
    expect(serverText({ error: "옛 문장" })).toBe("옛 문장");
    expect(serverText({ error: "문장", errorText: { text: "문장 {a}", values: { a: { bad: 1 } } } })).toBe("문장");
    expect(serverText({ error: "문장 1", errorText: { text: "문장 {a}", values: { a: 1 } } })).toBe("문장 1");
    expect(serverText({})).toBeNull();
    expect(isLocalizedText({ text: "a", values: [1] })).toBe(false);
  });

  it("값에 끼운 이름과 다른 오류의 이유도 함께 번역하고, 한국어 문장은 그대로다", () => {
    const inner = new TextError("작업 폴더를 찾을 수 없습니다.");
    const error = new TextError("{name}에 작업을 맡기지 못했습니다: {error}", { name: "PC", error: errorValue(inner) });
    expect(error.message).toBe("PC에 작업을 맡기지 못했습니다: 작업 폴더를 찾을 수 없습니다.");
    const { errorText } = errorBody(error);
    expect(isLocalizedText(errorText)).toBe(true);
    expect(translate(en, "en", errorText!.text, errorText!.values)).toBe("Could not delegate the task to PC: Working folder not found.");
    expect(errorValue(new Error("raw"))).toBe("raw");
  });

  it("여러 문장을 이은 상태 글은 한국어로 저장하고, 화면에서는 문장마다 번역한다", () => {
    const done = joinTexts([phrase("취약점을 찾지 못했습니다."), phrase("검사 {count}개는 끝내지 못했습니다.", { count: 2 })]);
    const row = storedDetail(done);
    expect(row.detail).toBe("취약점을 찾지 못했습니다. 검사 2개는 끝내지 못했습니다.");
    const saved = savedText(row.detail_text, row.detail)!;
    expect(plainText(saved)).toBe(row.detail);
    expect(translate(en, "en", saved.text, saved.values)).toBe("No vulnerabilities were found. 2 scans did not finish.");
    // 값이 없는 문장은 글만 저장하고, 옛 행이나 망가진 행은 없는 것으로 본다.
    expect(storedDetail("채팅을 지워 멈췄습니다.")).toEqual({ detail: "채팅을 지워 멈췄습니다.", detail_text: null });
    expect([savedText(null, "가"), savedText("{", "가"), savedText('{"text":1}', "가")]).toEqual([undefined, undefined, undefined]);
    // 이유만 비우거나 옛 버전이 이유만 고쳤으면 남은 틀을 쓰지 않는다. 길어서 자른 이유는 그대로 쓴다.
    expect([savedText(row.detail_text, ""), savedText(row.detail_text, "다른 이유")]).toEqual([undefined, undefined]);
    const long = storedDetail(phrase("이유: {reason}", { reason: "가".repeat(600) })); expect(savedText(long.detail_text, long.detail)).toBeDefined(); expect(long.detail_text!.length).toBeLessThan(600);
    // 원문을 틀로 감싼 값도 자르고, 앞부분만 같은 짧은 이유는 다른 이유로 본다.
    const wrapped = storedDetail(phrase("이유: {reason}", { reason: { text: "가".repeat(3_000) } })); expect(wrapped.detail_text!.length).toBeLessThan(600); expect(savedText(wrapped.detail_text, wrapped.detail)).toBeDefined(); expect(savedText(row.detail_text, row.detail.slice(0, 8))).toBeUndefined();
  });

  it("상태 글은 DB의 JSON 그대로도 읽고, 틀이 없으면 받은 글을 보인다", () => {
    const { detail, detail_text } = storedDetail(phrase("{name}가 꺼졌습니다.", { name: "Codex" }));
    expect([serverLabel(detail, detail_text), serverLabel(null, detail_text), serverLabel("나중에 바뀐 글", detail_text)]).toEqual([detail, detail, "나중에 바뀐 글"]);
    expect([serverLabel("받은 글", null), serverLabel("받은 글", "{"), serverLabel(null)]).toEqual(["받은 글", "받은 글", ""]);
    expect(serverLabels(["한 줄"], [phrase("{port}번 포트", { port: 22 }), "둘째 줄"])).toEqual(["22번 포트", "둘째 줄"]);
    expect(serverLabels(["한 줄"], undefined)).toEqual(["한 줄"]);
  });

  it("다른 WAM의 오류는 번역용 틀까지 넘겨받고, 옛 WAM의 문장은 그대로 쓴다", () => {
    const fallback = { text: "그 컴퓨터가 응답하지 않습니다." };
    expect(errorBody(replyError(errorBody(new TextError("폴더가 아닙니다.")), fallback))).toEqual({ error: "폴더가 아닙니다.", errorText: { text: "폴더가 아닙니다.", values: {} } });
    expect(replyError({ error: "옛 문장" }, fallback, 409)).toMatchObject({ message: "옛 문장", statusCode: 409 });
    expect(replyError("깨진 답", fallback, 502)).toMatchObject({ message: fallback.text, statusCode: 502 });
    expect(replyReason({}, 500)).toBe(500);
  });
});
