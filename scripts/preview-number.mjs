import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPOSITORY = "ljy1348/web-agent-manager";
// 만드는 곳마다 3으로 나눈 나머지를 달리 쓴다. 서로의 진행 상황을 몰라도 번호가 겹치지 않는다.
const SLOT = { mac: 1, windows: 2 };
// GitHub는 여러 실행이 동시에 돌 수 있어, 이만큼 이어진 실행끼리도 번호가 다르게 실행 번호로 한 번 더 나눈다.
const RUNS = 10;

// 공개된 미리보기 가운데 가장 높은 번호. 없으면 0이다.
export function highestPreview(tags) {
  return Math.max(0, ...tags.map((tag) => Number(/-preview\.(\d+)$/.exec(tag)?.[1] ?? 0)));
}

// 다음 미리보기 번호를 정한다. 사용자 컴퓨터와 GitHub 양쪽에서 만들므로 이미 공개한 번호와 GitHub 실행 번호보다 커야 한다(#328, #380).
export function nextPreviewNumber({ tags, latestRun, ownRun = null, platform }) {
  const next = Math.max(highestPreview(tags), ownRun ?? latestRun) + 1;
  const [slot, step] = ownRun === null ? [SLOT[platform] ?? 0, 3] : [ownRun % RUNS * 3, RUNS * 3];
  return next + (slot - next % step + step) % step;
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
