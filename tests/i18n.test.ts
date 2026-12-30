import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { fillText, isLocalizedText, pickLanguage, translate, type Catalog, type Translation } from "../src/shared/i18n";
import en from "../src/shared/locales/en";
import ja from "../src/shared/locales/ja";
import zhCN from "../src/shared/locales/zh-CN";
import { errorBody, TextError } from "../src/server/core/text-error";
import { resolveLanguage, serverText, t, tLabel } from "../src/client/lib/i18n";
import { intervalLabel, weekdayLabel } from "../src/client/lib/schedules";
import { withNodes } from "../src/client/lib/text-nodes";

const ROOT = path.resolve(import.meta.dirname, "..");
const CATALOGS: Record<string, Catalog> = { en, ja, "zh-CN": zhCN };
const HANGUL = /[가-힣]/;
// 모두 옮긴 화면 폴더. 여기 있는 파일은 t를 가져오지 않아도 직접 쓴 한국어를 찾는다.
const TRANSLATED_FOLDERS = [
  "src/client/components",
  "src/client/features/browser",
  "src/client/features/chat",
  "src/client/features/files",
  "src/client/features/git",
  "src/client/features/instructions",
  "src/client/features/overview",
  "src/client/features/schedules",
  "src/client/features/settings",
  "src/client/features/shell",
  "src/client/features/terminal",
  "src/client/features/tools",
];

function sources(folder: string): string[] {
  return fs.readdirSync(path.join(ROOT, folder), { recursive: true, encoding: "utf8" })
    .filter((name) => /\.tsx?$/.test(name)).map((name) => path.join(folder, name));
}

// 코드에서 번역할 문구(t, phrase, TextError의 첫 값)와, 옮긴 파일에 직접 쓴 한국어를 찾는다.
function scan(file: string, text = fs.readFileSync(path.join(ROOT, file), "utf8")): { used: string[]; problems: string[] } {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const translates = source.statements.some((node) => ts.isImportDeclaration(node) && /(?:^|\/)i18n$/.test((node.moduleSpecifier as ts.StringLiteral).text)
    && !!node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings) && node.importClause.namedBindings.elements.some((item) => item.name.text === "t"));
  const migrated = translates || TRANSLATED_FOLDERS.some((folder) => file.startsWith(path.join(folder, path.sep)));
  const used: string[] = [];
  const problems: string[] = [];
  const at = (node: ts.Node): string => `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  const visit = (node: ts.Node): void => {
    const callee = ts.isCallExpression(node) || ts.isNewExpression(node) ? node.expression.getText() : "";
    if ((ts.isCallExpression(node) && ((callee === "t" && translates) || callee === "phrase")) || (ts.isNewExpression(node) && callee === "TextError")) {
      const [first, ...rest] = (node as ts.CallExpression | ts.NewExpression).arguments ?? [];
      if (first && ts.isStringLiteralLike(first)) used.push(first.text);
      else problems.push(`${at(node)} 번역할 문구는 값을 끼우지 않은 문장이어야 합니다`);
      rest.forEach(visit);
      return;
    }
    // 개발자가 보는 콘솔과 서버 기록은 번역하지 않는다.
    if (/^(?:console|log)\.|^logChatTrace$/.test(callee)) return;
    if (migrated && (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) || ts.isJsxText(node)) && HANGUL.test(node.text)) problems.push(`${at(node)} 직접 쓴 한국어: ${node.text.trim()}`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { used, problems };
}

const forms = (entry: Translation): string[] => (typeof entry === "string" ? [entry] : [entry.one, entry.other]);
const slots = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

// 아직 옮기지 않아 파일의 다른 문구가 한국어인 화면. TRANSLATION_READY 때문에 한국어로만 보인다.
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

  it("옮긴 파일에는 한국어를 직접 쓰지 않는다", () => {
    expect(scans.flatMap((item) => item.problems)).toEqual([]);
  });

  it("직접 쓴 한국어와 값을 끼운 문구를 검사가 실제로 찾는다", () => {
    const code = 'import { t } from "./lib/i18n";\nconst a = <p title="제목">본문 {t("저장")}</p>;\nconst b = `파일 ${n}개`;\nt(`파일 ${n}개`);\nconsole.warn("기록");';
    const result = scan("sample.tsx", code);
    expect(result.used).toEqual(["저장"]);
    expect(result.problems).toHaveLength(5);
    expect(scan("sample.tsx", code.replace(/^.*\n/, "")).problems).toEqual([]);
    expect(scan("shared.ts", 'const a = phrase("쉬움"); const b = "그대로";')).toEqual({ used: ["쉬움"], problems: [] });
  });

  it("다 옮긴 폴더는 t를 가져오지 않은 파일도 검사하고, 목록의 폴더가 실제로 있다", () => {
    const code = "const a = <p>본문</p>;";
    expect(scan(path.join(TRANSLATED_FOLDERS[0], "sample.tsx"), code).problems).toHaveLength(1);
    expect(scan(path.join("src/client/other", "sample.tsx"), code).problems).toEqual([]);
    for (const folder of TRANSLATED_FOLDERS) expect(sources(folder).length, folder).toBeGreaterThan(0);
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
});
