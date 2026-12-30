#!/usr/bin/env bash
# 맥(Apple Silicon)이나 윈도우(Git Bash)에서 데스크톱 앱을 직접 만든다(#323). GitHub 빌드(release-desktop.yml)와 같은 순서를 따른다.
# 사용법: bash scripts/build-desktop-local.sh [--publish]
# 만든 앱은 이 컴퓨터에 설치된 앱의 업데이트로 나온다(설정 → 운영 → 앱 업데이트에서 켰을 때, #357).
# --publish를 붙이면 대신 미리보기로 공개해 모든 앱의 업데이트 버튼에 나온다(#328). 실행 중인 앱은 건드리지 않고 시험도 하지 않는다.
set -euo pipefail
NODE_VERSION=v22.23.1
REPOSITORY=ljy1348/web-agent-manager
publish=false
case "${1:-}" in --publish) publish=true;; "") ;; *) echo "사용법: bash scripts/build-desktop-local.sh [--publish]"; exit 1;; esac

case "$(uname -s) $(uname -m)" in
  "Darwin arm64") platform=mac; name="node-$NODE_VERSION-darwin-arm64"; archive="$name.tar.gz";;
  MINGW*" x86_64"|MSYS*" x86_64") platform=windows; name="node-$NODE_VERSION-win-x64"; archive="$name.zip";;
  *) echo "Apple Silicon 맥이나 64비트 윈도우의 Git Bash에서만 만들 수 있습니다."; exit 1;;
esac
if [ "$platform" = mac ]; then xcode-select -p >/dev/null 2>&1 || { echo "컴파일 도구가 없습니다. xcode-select --install 로 설치한 뒤 다시 실행해 주세요."; exit 1; }; fi

cd "$(dirname "$0")/.."
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "저장하지 않은 변경이 있어 멈춥니다."; exit 1; }
commit="$(git rev-parse HEAD)"
gh auth status >/dev/null 2>&1 || { echo "GitHub에 로그인돼 있지 않습니다. gh auth login 을 먼저 실행해 주세요."; exit 1; }
# 누구나 볼 수 없는 코드로 만든 앱을 공개하지 않는다.
if $publish; then gh api "repos/$REPOSITORY/commits/$commit" --silent 2>/dev/null || { echo "공개 저장소에 없는 커밋이라 공개할 수 없습니다. 먼저 푸시해 주세요."; exit 1; }; fi

work="$(mktemp -d)"
trap 'rm -rf "$work"; git checkout -q HEAD -- package.json' EXIT

# Homebrew의 Node는 다른 라이브러리에 기대어 앱에 넣으면 켜지지 않을 수 있다. 공식 파일로 설치부터 묶기까지 한다.
echo "[1/6] Node $NODE_VERSION 받기"
curl -fsSL -o "$work/$archive" "https://nodejs.org/dist/$NODE_VERSION/$archive"
curl -fsSL -o "$work/sums" "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
(cd "$work" && grep " $archive\$" sums | shasum -a 256 -c -)
if [ "$platform" = mac ]; then
  tar -xzf "$work/$archive" -C "$work"; export PATH="$work/$name/bin:$PATH"
else
  # Git Bash의 tar는 zip을 풀지 못한다.
  "$(cygpath "$SYSTEMROOT")/System32/tar.exe" -xf "$(cygpath -w "$work/$archive")" -C "$(cygpath -w "$work")"; export PATH="$work/$name:$PATH"
fi
[ "$(node --version)" = "$NODE_VERSION" ] || { echo "받은 Node가 쓰이지 않습니다: $(node --version)"; exit 1; }

echo "[2/6] 필요한 패키지 설치"
npm ci
if $publish; then node scripts/preview-number.mjs "$platform" > "$work/number"; else node scripts/local-build.mjs version > "$work/number"; fi
node scripts/mark-preview-version.mjs "$(cat "$work/number")"
tag="v$(node -p "require('./package.json').version")"
echo "[3/6] 앱 만들기"
npm run build
npm run test:built
echo "[4/6] 앱에 넣을 부품 준비"
if [ "$platform" = mac ]; then
  mkdir -p build-resources/mac-node
  cp "$work/$name/bin/node" build-resources/mac-node/node
  chmod 755 build-resources/mac-node/node node_modules/node-pty/prebuilds/darwin-*/spawn-helper
  node scripts/fix-node-pty-mac.mjs
  node scripts/check-pty-leak.mjs
  builder=(--mac --arm64)
else
  mkdir -p build-resources/win-node
  cp "$work/$name/node.exe" build-resources/win-node/node.exe
  builder=(--win)
fi
echo "[5/6] 설치 파일 묶기"
node scripts/local-build.mjs clean "${tag#v}"
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder "${builder[@]}" --publish never

echo "[6/6] 결과 정리"
files="release/local/$tag"
mkdir -p "$files"
find "$files" -type f -delete
while IFS= read -r -d '' file; do
  output="$(basename "$file")"; cp "$file" "$files/${output// /.}"
done < <(find release/desktop -maxdepth 1 -type f -name "*${tag#v}*" \( -name '*.dmg' -o -name '*.zip' -o -name '*.exe' \) -print0)
node scripts/release-assets.mjs rename "$files"
node scripts/create-release-checksums.mjs "$files" RELEASE-SHA256SUMS
cat "$files/RELEASE-SHA256SUMS"
# 앱이 업데이트할 때 찾는 파일이 빠진 채 공개하지 않는다.
if [ "$platform" = mac ]; then needed=("web-agent-manager-${tag#v}-arm64-mac.zip"); label="Mac"; else needed=("web-agent-manager.Setup.${tag#v}.exe" "web-agent-manager-${tag#v}-windows-portable.zip"); label="Windows"; fi
for file in "${needed[@]}"; do [ -f "$files/$file" ] || { echo "업데이트에 필요한 파일이 없습니다: $file"; exit 1; }; done
if $publish; then
  assets=(); while IFS= read -r -d '' asset; do assets+=("$asset"); done < <(node scripts/release-assets.mjs arguments "$files")
  gh release create "$tag" "${assets[@]}" --repo "$REPOSITORY" --prerelease --latest=false --target "$commit" --title "web-agent-manager $tag ($label)" --notes "정식으로 나오기 전의 미리보기입니다. 미리보기 앱은 업데이트 버튼으로 받을 수 있습니다."
  echo "공개했습니다: $tag"
else
  node scripts/local-build.mjs place "$files" "${tag#v}"
  echo "끝났습니다(공개하지 않음): $files"
fi
