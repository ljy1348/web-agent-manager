// 공개 접미사 목록을 받아 확장 프로그램과 서버가 함께 쓰는 파일을 새로 만든다(#290).
// 사용: node scripts/update-public-suffixes.mjs
import fs from "node:fs";
import { domainToASCII } from "node:url";

const SOURCE = "https://publicsuffix.org/list/public_suffix_list.dat";
const response = await fetch(SOURCE);
if (!response.ok) throw new Error(`목록을 받지 못했습니다(${response.status}).`);
const text = await response.text();
const version = /^\/\/ VERSION: (\S+)/m.exec(text)?.[1] ?? "알 수 없음";
const rules = text.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("//")).flatMap((line) => {
  const [, mark, name] = /^(!|\*\.)?(.+)$/.exec(line);
  const ascii = domainToASCII(name);
  if (!ascii) throw new Error(`읽지 못한 규칙: ${line}`);
  // 점이 없는 최상위 이름은 목록에 없어도 접미사로 보므로 뺀다.
  return mark || ascii.includes(".") ? [`${mark ?? ""}${ascii}`] : [];
});
if (rules.length < 5_000) throw new Error("목록이 너무 짧습니다.");
fs.writeFileSync(new URL("../src/client/public/browser-extension/suffixes.js", import.meta.url), `// 여러 사람이 나눠 쓰는 도메인의 목록. scripts/update-public-suffixes.mjs가 만든다. 직접 고치지 않는다.
// 출처: ${SOURCE} (${version})
// This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0.
// If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
export const SUFFIXES = \`${rules.join("\n")}\`;
`);
console.log(`${rules.length}개, ${version}`);
