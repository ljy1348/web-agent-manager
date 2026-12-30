import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPOSITORY = "ljy1348/web-agent-manager";
const STEP = { mac: 1, windows: 2 };

// 공개된 미리보기 가운데 가장 높은 번호. 없으면 0이다.
export function highestPreview(tags) {
  return Math.max(0, ...tags.map((tag) => Number(/-preview\.(\d+)$/.exec(tag)?.[1] ?? 0)));
}

// 다음 미리보기 번호를 정한다. 사용자 컴퓨터와 GitHub 양쪽에서 만들므로 이미 공개한 번호보다 커야 한다(#328).
// GitHub에서 만들 때는 실행 번호를 쓰되, 이미 지나갔거나 곧 겹칠 번호면 앞지른다. 맥과 윈도우를 함께 시작해도 겹치지 않게 간격을 달리한다.
export function nextPreviewNumber({ tags, latestRun, ownRun = null, platform }) {
  const highest = highestPreview(tags);
  if (ownRun !== null) return ownRun > highest + 2 ? ownRun : highest + (STEP[platform] ?? 3);
  return Math.max(highest, latestRun) + (STEP[platform] ?? 3);
}

// GitHub CLI로 공개된 태그와 마지막 실행 번호를 읽는다.
function gh(...parameters) {
  return execFileSync("gh", ["api", ...parameters], { encoding: "utf8" }).trim();
}

// 공개 저장소의 최근 릴리스 태그.
export function releasedTags() {
  return gh(`repos/${REPOSITORY}/releases?per_page=100`, "--jq", ".[].tag_name").split("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [platform, run] = process.argv.slice(2);
  const tags = releasedTags();
  const latestRun = run ? 0 : Number(gh(`repos/${REPOSITORY}/actions/workflows/release-desktop.yml/runs?per_page=1`, "--jq", ".workflow_runs[0].run_number // 0"));
  console.log(nextPreviewNumber({ tags, latestRun, ownRun: run ? Number(run) : null, platform }));
}
