import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 릴리스에 올리는 파일의 공개 이름과 화면에 보일 설명(#178). [빌드한 이름, 공개 이름, 설명] 순서다.
// Setup.exe와 -mac.zip, -windows-portable.zip은 이미 설치한 앱의 업데이트가 이 이름으로 찾으므로(self-update.ts의 desktopAsset) 바꾸지 않는다.
const ASSETS = [
  [/^web-agent-manager[. ]Setup[. ].+\.exe$/, null, "Windows 설치 파일 (보통은 이 파일)"],
  [/^(web-agent-manager-.+)-win(?:dows-portable)?\.zip$/, "$1-windows-portable.zip", "Windows 포터블 (설치 없이 압축을 풀어 실행)"],
  [/^(web-agent-manager-.+)-(?:mac-apple-silicon|arm64)\.dmg$/, "$1-mac-apple-silicon.dmg", "Mac 설치 파일 (Apple Silicon, M1 이후)"],
  [/^(web-agent-manager-.+?)(?:-mac-intel)?\.dmg$/, "$1-mac-intel.dmg", "Mac 설치 파일 (Intel)"],
  [/^web-agent-manager-.+-arm64-mac\.zip$/, null, "Mac 앱 자동 업데이트용 (Apple Silicon, 직접 받지 않아도 됨)"],
  [/^web-agent-manager-.+-mac\.zip$/, null, "Mac 앱 자동 업데이트용 (Intel, 직접 받지 않아도 됨)"],
  [/^web-agent-manager_.+\.deb$/, null, "Linux 설치 파일 (Ubuntu, Debian)"],
  [/^(web-agent-manager-.+?)(?:-linux-portable)?\.AppImage$/, "$1-linux-portable.AppImage", "Linux 포터블 (설치 없이 실행)"],
  [/^web-agent-manager-(?:server-)?v.+-windows-wsl-x64\.zip$/, null, "서버용 압축 파일: Windows WSL (터미널로 설치)"],
  [/^web-agent-manager-(?:server-)?v.+-windows-x64\.zip$/, null, "서버용 압축 파일: Windows (터미널로 설치)"],
  [/^web-agent-manager-(?:server-)?v.+-macos-arm64\.zip$/, null, "서버용 압축 파일: Mac Apple Silicon (터미널로 설치)"],
  [/^web-agent-manager-(?:server-)?v.+-macos-x64\.zip$/, null, "서버용 압축 파일: Mac Intel (터미널로 설치)"],
  [/^web-agent-manager-(?:server-)?v.+-linux-x64\.zip$/, null, "서버용 압축 파일: Linux (터미널로 설치)"],
  [/^web-agent-manager-sbom\.cdx\.json$/, null, "포함된 구성 요소 목록 (SBOM)"],
  [/^RELEASE-SHA256SUMS$/, null, "체크섬: 전체 파일 (자동 업데이트가 사용)"],
  [/^SHA256SUMS$/, null, "체크섬: 서버용 압축 파일 (자동 업데이트가 사용)"],
];

// 빌드한 파일의 공개 이름과 설명을 구한다. 모르는 파일은 이름을 그대로 두고 설명을 비운다.
export function describeAsset(name) {
  const found = ASSETS.find(([pattern]) => pattern.test(name));
  if (!found) return { name, label: "" };
  const [pattern, publicName, label] = found;
  return { name: publicName ? name.replace(pattern, publicName) : name, label };
}

// 디렉터리의 파일을 공개 이름으로 바꾼다. 같은 이름이 이미 있으면 덮어쓰지 않고 멈춘다.
export function renameAssets(directory) {
  for (const current of fs.readdirSync(directory)) {
    const { name } = describeAsset(current);
    if (name === current) continue;
    if (fs.existsSync(path.join(directory, name))) throw new Error(`중복된 릴리스 파일 이름: ${name}`);
    fs.renameSync(path.join(directory, current), path.join(directory, name));
  }
}

// gh release create·upload가 받는 '경로#설명' 목록을 만든다.
export function assetArguments(directory) {
  return fs.readdirSync(directory).sort().map((name) => {
    const { label } = describeAsset(name);
    return path.join(directory, name) + (label ? `#${label}` : "");
  });
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const [, , command, directory] = process.argv;
  if (command === "rename" && directory) renameAssets(directory);
  else if (command === "arguments" && directory) process.stdout.write(assetArguments(directory).map((item) => `${item}\0`).join(""));
  else throw new Error("사용법: release-assets.mjs rename|arguments <디렉터리>");
}
