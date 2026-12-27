import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 정식 번호 뒤에 미리보기 표시와 빌드 번호를 붙인다. 이미 붙어 있으면 번호만 바꾼다.
export function previewVersion(version, build) {
  if (!/^\d+$/.test(String(build))) throw new Error("빌드 번호가 필요합니다.");
  return `${version.split("-")[0]}-preview.${build}`;
}

// 빌드 컴퓨터의 package.json만 고친다. 저장소의 버전은 바꾸지 않는다.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const metadata = JSON.parse(fs.readFileSync("package.json", "utf8"));
  metadata.version = previewVersion(metadata.version, process.argv[2]);
  fs.writeFileSync("package.json", `${JSON.stringify(metadata, null, 2)}\n`);
  console.log(`미리보기 버전: ${metadata.version}`);
}
