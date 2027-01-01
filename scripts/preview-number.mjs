import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPOSITORY = "ljy1348/web-agent-manager";
// 공개된 미리보기 가운데 가장 높은 번호. 없으면 0이다.
export function highestPreview(tags) {
  return Math.max(0, ...tags.map((tag) => Number(/-preview\.(\d+)$/.exec(tag)?.[1] ?? 0)));
}

// 다음 미리보기 번호. 미리보기 하나에 맥·윈도우·리눅스 앱을 모두 넣고 번호는 공개를 시작한 곳에서 한 번만 정한다.
export function nextPreviewNumber(tags) {
  return highestPreview(tags) + 1;
}

// GitHub CLI로 읽는다.
function gh(...parameters) {
  return execFileSync("gh", ["api", ...parameters], { encoding: "utf8" }).trim();
}

// 공개 저장소의 최근 릴리스 태그.
export function releasedTags() {
  return gh(`repos/${REPOSITORY}/releases?per_page=100`, "--jq", ".[].tag_name").split("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(nextPreviewNumber(releasedTags()));
