#!/usr/bin/env bash
# 데스크톱 앱을 직접 만든다(#323). 맥(Apple Silicon)에서는 맥·윈도우·리눅스 앱을 모두 만들 수 있고, 윈도우(Git Bash)에서는 윈도우 앱만 만든다.
# 사용법: bash scripts/build-desktop-local.sh [--all|--publish]
# 그냥 실행하면 이 컴퓨터용 앱만 만든다. 설치된 앱의 업데이트로 나온다(설정 → 운영 → 앱 업데이트에서 켰을 때, #357).
# --all은 세 운영체제의 앱과 서버용 압축 파일을 모두 만들기만 하고, --publish는 모두 만들어 미리보기 하나로 공개한다(#328). 하나라도 실패하면 공개하지 않는다. 둘 다 맥에서만 된다.
# 실행 중인 앱은 건드리지 않고 시험도 하지 않는다.
set -euo pipefail
NODE_VERSION=v22.23.1
# 리눅스용 터미널 부품을 맥에서 컴파일하는 도구. 버전을 바꾸면 체크섬도 ziglang.org의 값으로 바꾼다.
ZIG=zig-aarch64-macos-0.17.1
ZIG_SHA256=75f1bc7a1e9852f17ec9a0c1895f767c4ec56d46bc8a834920eece1d0359dd8d
REPOSITORY=ljy1348/web-agent-manager
publish=false; all=false
case "${1:-}" in --publish) publish=true; all=true;; --all) all=true;; "") ;; *) echo "사용법: bash scripts/build-desktop-local.sh [--all|--publish]"; exit 1;; esac

case "$(uname -s) $(uname -m)" in
  "Darwin arm64") platform=mac; name="node-$NODE_VERSION-darwin-arm64"; archive="$name.tar.gz";;
  MINGW*" x86_64"|MSYS*" x86_64") platform=windows; name="node-$NODE_VERSION-win-x64"; archive="$name.zip";;
  *) echo "Apple Silicon 맥이나 64비트 윈도우의 Git Bash에서만 만들 수 있습니다."; exit 1;;
esac
if $all && [ "$platform" != mac ]; then echo "세 운영체제의 앱은 맥에서만 모두 만들 수 있습니다."; exit 1; fi
targets=("$platform"); if $all; then targets=(mac windows linux); fi
if [ "$platform" = mac ]; then xcode-select -p >/dev/null 2>&1 || { echo "컴파일 도구가 없습니다. xcode-select --install 로 설치한 뒤 다시 실행해 주세요."; exit 1; }; fi

cd "$(dirname "$0")/.."
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "저장하지 않은 변경이 있어 멈춥니다."; exit 1; }
commit="$(git rev-parse HEAD)"
gh auth status >/dev/null 2>&1 || { echo "GitHub에 로그인돼 있지 않습니다. gh auth login 을 먼저 실행해 주세요."; exit 1; }
# 누구나 볼 수 없는 코드로 만든 앱을 공개하지 않는다. 공개 저장소의 같은 가지에 올린 커밋이어야 한다.
branch="$(git rev-parse --abbrev-ref HEAD)"
if $publish; then [ "$(gh api "repos/$REPOSITORY/branches/$branch" --jq .commit.sha 2>/dev/null)" = "$commit" ] || { echo "공개 저장소의 $branch 가지와 커밋이 달라 공개할 수 없습니다. 먼저 푸시하거나 받아 주세요."; exit 1; }; fi

work="$(mktemp -d)"
finish() { rm -rf "$work"; git checkout -q HEAD -- package.json; }
trap finish EXIT

# Homebrew의 Node는 다른 라이브러리에 기대어 앱에 넣으면 켜지지 않을 수 있다. 공식 파일로 설치부터 묶기까지 한다.
echo "[1/6] Node $NODE_VERSION 받기"
curl -fsSL -o "$work/sums" "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
# nodejs.org의 파일을 받아 체크섬을 확인한다.
node_file() { mkdir -p "$work/$(dirname "$1")"; curl -fsSL -o "$work/$1" "https://nodejs.org/dist/$NODE_VERSION/$1"; (cd "$work" && grep " $1\$" sums | shasum -a 256 -c -); }
node_file "$archive"
if [ "$platform" = mac ]; then
  tar -xzf "$work/$archive" -C "$work"; export PATH="$work/$name/bin:$PATH"
else
  # Git Bash의 tar는 zip을 풀지 못한다.
  "$(cygpath "$SYSTEMROOT")/System32/tar.exe" -xf "$(cygpath -w "$work/$archive")" -C "$(cygpath -w "$work")"; export PATH="$work/$name:$PATH"
fi
[ "$(node --version)" = "$NODE_VERSION" ] || { echo "받은 Node가 쓰이지 않습니다: $(node --version)"; exit 1; }

echo "[2/6] 필요한 패키지 설치"
npm ci
if $publish; then node scripts/preview-number.mjs > "$work/number"; else node scripts/local-build.mjs version > "$work/number"; fi
node scripts/mark-preview-version.mjs "$(cat "$work/number")"
tag="v$(node -p "require('./package.json').version")"
echo "[3/6] 앱 만들기"
npm run build
npm run test:built
echo "[4/6] 앱에 넣을 부품 준비"
node scripts/local-build.mjs clean "${tag#v}"
export CSC_IDENTITY_AUTO_DISCOVERY=false
if [ "$platform" = mac ]; then
  mkdir -p build-resources/mac-node
  cp "$work/$name/bin/node" build-resources/mac-node/node
  chmod 755 build-resources/mac-node/node node_modules/node-pty/prebuilds/darwin-*/spawn-helper
  node scripts/fix-node-pty-mac.mjs
  node scripts/check-pty-leak.mjs
else
  mkdir -p build-resources/win-node
  cp "$work/$name/node.exe" build-resources/win-node/node.exe
fi

# 다른 운영체제의 앱을 묶을 폴더를 만든다. 코드는 방금 만든 것을 그대로 쓰고, 패키지는 lockfile대로 그 운영체제용을 받는다.
prepare_other() {
  local os="$1" stage="$work/$2"
  mkdir -p "$stage"; git archive HEAD | tar -x -C "$stage"; cp package.json "$stage/"; cp -R dist "$stage/"
  # 설치 스크립트는 이 컴퓨터용 파일을 만들므로 돌리지 않는다. 스크립트가 필요한 것은 better-sqlite3와 node-pty뿐이고 아래에서 따로 넣는다.
  (cd "$stage" && npm ci --omit=dev --ignore-scripts --os="$os" --cpu=x64 --libc=glibc)
  (cd "$stage/node_modules/better-sqlite3" && node ../prebuild-install/bin.js --platform "$os" --arch x64 --runtime node --target "${NODE_VERSION#v}")
}
if $all; then
  # node-pty에는 윈도우용 파일이 들어 있다. 서버용 Node만 더 넣는다.
  prepare_other win32 windows
  node_file win-x64/node.exe
  mkdir -p "$work/windows/build-resources/win-node"; cp "$work/win-x64/node.exe" "$work/windows/build-resources/win-node/node.exe"

  # node-pty에는 리눅스용 파일이 없다. binding.gyp와 같은 설정으로 컴파일한다. glibc 2.28은 Node 22가 요구하는 가장 낮은 버전이다.
  prepare_other linux linux
  curl -fsSL -o "$work/$ZIG.tar.xz" "https://ziglang.org/download/${ZIG##*-}/$ZIG.tar.xz"
  (cd "$work" && echo "$ZIG_SHA256  $ZIG.tar.xz" | shasum -a 256 -c - && tar -xf "$ZIG.tar.xz")
  pty="$work/linux/node_modules/node-pty"; mkdir -p "$pty/build/Release"
  ZIG_GLOBAL_CACHE_DIR="$work/zig-cache" ZIG_LOCAL_CACHE_DIR="$work/zig-cache" "$work/$ZIG/zig" c++ -target x86_64-linux-gnu.2.28 -shared -fPIC -O2 -s -std=gnu++20 -Wall -D_FORTIFY_SOURCE=2 \
    -DNODE_GYP_MODULE_NAME=pty -DBUILDING_NODE_EXTENSION -DNAPI_CPP_EXCEPTIONS "-DNAPI_VERSION=$(node -p process.versions.napi)" \
    -I "$work/$name/include/node" -I node_modules/node-addon-api -o "$pty/build/Release/pty.node" "$pty/src/unix/pty.cc" -lutil
fi

echo "[5/6] 설치 파일 묶기"
electron="$(node -p "require('electron/package.json').version")"
for target in "${targets[@]}"; do
  case "$target" in mac) builder=(--mac --arm64);; windows) builder=(--win --x64);; linux) builder=(--linux --x64);; esac
  # 기본 NSIS·AppImage 도구는 Intel 맥용이라 Rosetta가 없으면 켜지지 않는다. Apple Silicon용이 든 묶음을 쓴다.
  if [ "$target" != "$platform" ]; then builder+=(--projectDir "$work/$target" "-c.directories.output=$PWD/release/desktop" "-c.electronVersion=$electron" -c.toolsets.nsis=1.2.1 -c.toolsets.appimage=1.0.3); fi
  npx electron-builder "${builder[@]}" --publish never
done
node scripts/check-desktop-packages.mjs "${tag#v}" "${targets[@]}"

# 화면 없는 서버에 설치하는 압축 파일. 코드가 같고 설치할 때 그 컴퓨터에서 패키지를 받는다. 서버는 SHA256SUMS가 있는 릴리스에 자기 것이 있다고 보므로 모두 만든다.
# 이 폴더의 artifacts 같은 곳에 있는 커밋하지 않은 파일이 섞이지 않게, 커밋한 것만 꺼낸 폴더에서 만든다.
if $all; then
  mkdir -p "$work/server"; git archive HEAD | tar -x -C "$work/server"; cp package.json "$work/server/"; cp -R dist "$work/server/"; ln -s "$PWD/node_modules" "$work/server/node_modules"
  (cd "$work/server" && npx tsx scripts/package-release.ts)
fi

echo "[6/6] 결과 정리"
files="release/local/$tag"
mkdir -p "$files"
find "$files" -type f -delete
while IFS= read -r -d '' file; do
  output="$(basename "$file")"; cp "$file" "$files/${output// /.}"
done < <(find release/desktop -maxdepth 1 -type f -name "*${tag#v}*" \( -name '*.dmg' -o -name '*.zip' -o -name '*.exe' -o -name '*.AppImage' -o -name '*.deb' \) -print0)
if $all; then cp "$work"/server/release/archives/* "$files/"; fi
node scripts/release-assets.mjs rename "$files"
node scripts/create-release-checksums.mjs "$files" RELEASE-SHA256SUMS
cat "$files/RELEASE-SHA256SUMS"
# 앱이 업데이트할 때 찾는 파일이 빠진 채 공개하지 않는다.
mac=("web-agent-manager-${tag#v}-arm64-mac.zip"); windows=("web-agent-manager.Setup.${tag#v}.exe" "web-agent-manager-${tag#v}-windows-portable.zip"); linux=("web-agent-manager-${tag#v}-linux-portable.AppImage" "web-agent-manager_${tag#v}_amd64.deb")
if $all; then needed=("${mac[@]}" "${windows[@]}" "${linux[@]}" SHA256SUMS); for id in linux-x64 macos-x64 macos-arm64 windows-wsl-x64 windows-x64; do needed+=("web-agent-manager-server-$tag-$id.zip"); done; elif [ "$platform" = mac ]; then needed=("${mac[@]}"); else needed=("${windows[@]}"); fi
for file in "${needed[@]}"; do [ -f "$files/$file" ] || { echo "업데이트에 필요한 파일이 없습니다: $file"; exit 1; }; done
if $publish; then
  assets=(); while IFS= read -r -d '' asset; do assets+=("$asset"); done < <(node scripts/release-assets.mjs arguments "$files")
  gh release create "$tag" "${assets[@]}" --repo "$REPOSITORY" --prerelease --latest=false --target "$commit" --title "web-agent-manager $tag" --notes "정식으로 나오기 전의 미리보기입니다. 미리보기 앱은 업데이트 버튼으로 받을 수 있습니다."
  echo "공개했습니다: $tag"
elif $all; then
  echo "끝났습니다(공개하지 않고 앱에도 넘기지 않음): $files"
else
  node scripts/local-build.mjs place "$files" "${tag#v}"
  echo "끝났습니다(공개하지 않음): $files"
fi
