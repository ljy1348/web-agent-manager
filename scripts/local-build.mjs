import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { highestPreview, releasedTags } from "./preview-number.mjs";

const { localBuildsDir } = createRequire(import.meta.url)("../electron/desktop-update.cjs");

// 공개하지 않고 이 컴퓨터에서 만든 앱의 버전을 정하고, 설치된 앱이 업데이트로 찾는 폴더에 넣는다(#357).
// 버전은 1.0.0-preview.<공개 번호>.local.<만든 시각>이다. 공개 번호를 새로 쓰지 않아 공개본과 겹치지 않고, 다음 공개 미리보기보다는 낮다.
const LOCAL = /\d+\.\d+\.\d+-preview\.\d+\.local\.\d{12}(?!\d)/;
const LOCAL_FOLDER = /^v?\d+\.\d+\.\d+-preview\.\d+\.local\.\d{12}$/;
// 옮기다 멈춘 폴더를 다음에 알아보고 지우는 이름.
const PLACING = ".placing-";
// 문제가 생겼을 때 바로 앞의 것으로 다시 바꿀 수 있게 두 개만 남긴다.
const KEEP = 2;
const SUMS = "RELEASE-SHA256SUMS";
const UPDATE_FILES = [/-mac\.zip$/, /-windows-portable\.zip$/, /^web-agent-manager\.Setup\..+\.exe$/];

const parse = (version) => {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-preview\.(\d+)(?:\.local\.(\d{12}))?)?$/.exec(version ?? "");
  return match && { core: match.slice(1, 4).map(Number), preview: match[4] === undefined ? null : Number(match[4]), stamp: Number(match[5] ?? 0) };
};
const compareCore = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const stampOf = (name) => Number(/\.local\.(\d{12})/.exec(name)[1]);

// 지금 설치된 버전보다 높고 다음 공개 미리보기보다 낮은 버전을 만든다. 시각은 컴퓨터의 시간대가 달라도 순서가 맞게 UTC로 적는다.
export function localBuildVersion({ version, tags, installed = null, now = new Date() }) {
  const current = parse(installed);
  let { core } = parse(version.split("-")[0]);
  if (current) {
    // 정식 버전을 쓰고 있으면 그 번호의 미리보기는 더 낮으므로 다음 패치 번호를 쓴다.
    const floor = current.preview === null ? [current.core[0], current.core[1], current.core[2] + 1] : current.core;
    if (compareCore(core, floor) < 0) core = floor;
  }
  const stamp = Number(now.toISOString().replace(/\D/g, "").slice(2, 14));
  // 컴퓨터의 시계가 뒤로 갔어도 설치된 것보다 높게 한다.
  return `${core.join(".")}-preview.${Math.max(highestPreview(tags), current?.preview ?? 0)}.local.${Math.max(stamp, (current?.stamp ?? 0) + 1)}`;
}

// 설치된 앱이 만든 앱을 찾는 폴더. 채팅마다 HOME이 다를 수 있어 계정의 실제 홈 폴더를 쓴다.
export function appLocalBuildsDir(platform = process.platform, env = process.env, home = os.userInfo().homedir) {
  if (platform === "darwin") return localBuildsDir(path.join(home, "Library", "Application Support", "web-agent-manager"));
  if (platform === "win32" && env.APPDATA) return localBuildsDir(path.join(env.APPDATA, "web-agent-manager"));
  throw new Error("맥과 윈도우에서만 쓸 수 있습니다.");
}

// 앱이 적어 둔 지금 설치된 버전을 읽는다. 이 컴퓨터에서 만든 앱을 쓰지 않으면 없다.
function installedVersion(directory) {
  try { return JSON.parse(fs.readFileSync(path.join(directory, "installed.json"), "utf8")).version; } catch { return null; }
}

// 이 스크립트가 만든 폴더만 새것부터 남기고 지운다. 앱이 읽는 중이라 못 지운 것은 다음에 지운다.
export function pruneLocalBuilds(directory, keep = KEEP) {
  if (!fs.existsSync(directory)) return;
  const folders = fs.readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const old = folders.filter((name) => LOCAL_FOLDER.test(name)).sort((a, b) => stampOf(b) - stampOf(a)).slice(keep);
  for (const name of [...old, ...folders.filter((name) => name.startsWith(PLACING))]) {
    try { fs.rmSync(path.join(directory, name), { recursive: true, force: true }); } catch { /* 다음에 지운다. */ }
  }
}

// 빌드 폴더에 남은 예전 결과를 지운다. 버전이 매번 달라 그냥 두면 계속 쌓이고, 공개할 때 함께 올라갈 수도 있다.
export function cleanBuildOutput(root, version = "") {
  const output = path.join(root, "release", "desktop");
  for (const name of fs.existsSync(output) ? fs.readdirSync(output) : []) {
    const found = LOCAL.exec(name)?.[0];
    if (found && found !== version) fs.rmSync(path.join(output, name), { force: true, recursive: true });
  }
  // 이번에 만들 것까지 합쳐 KEEP개가 되게 한다.
  pruneLocalBuilds(path.join(root, "release", "local"), KEEP - 1);
}

// 업데이트에 쓰는 파일과 체크섬을 앱이 찾는 폴더에 넣는다. 다 옮긴 뒤 이름을 바꿔 앱이 반쪽만 보는 일이 없게 한다.
export function placeLocalBuild({ files, version, directory }) {
  if (!LOCAL_FOLDER.test(version)) throw new Error(`이 컴퓨터에서 만든 버전이 아닙니다: ${version}`);
  const names = fs.readdirSync(files).filter((name) => name === SUMS || UPDATE_FILES.some((pattern) => pattern.test(name)));
  if (names.length < 2) throw new Error("업데이트에 쓸 파일이 없습니다.");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const placing = fs.mkdtempSync(path.join(directory, PLACING));
  try {
    for (const name of names) { fs.copyFileSync(path.join(files, name), path.join(placing, name)); fs.chmodSync(path.join(placing, name), 0o600); }
    fs.rmSync(path.join(directory, version), { recursive: true, force: true });
    fs.renameSync(placing, path.join(directory, version));
  } finally { fs.rmSync(placing, { recursive: true, force: true }); }
  pruneLocalBuilds(directory);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, first, second] = process.argv.slice(2);
  if (command === "version") {
    const { version } = JSON.parse(fs.readFileSync("package.json", "utf8"));
    console.log(localBuildVersion({ version, tags: releasedTags(), installed: process.env.CI ? null : installedVersion(appLocalBuildsDir()) }));
  } else if (command === "clean") cleanBuildOutput(".", first);
  else if (command === "place" && first && second) {
    placeLocalBuild({ files: first, version: second, directory: appLocalBuildsDir() });
    console.log("앱에 넘겼습니다. 설정 → 운영 → 앱 업데이트에서 '이 컴퓨터에서 만든 앱'을 켜 두었으면 이 버전으로 바꿀 수 있습니다.");
  } else throw new Error("사용법: local-build.mjs version | clean [버전] | place <파일 폴더> <버전>");
}
