#!/usr/bin/env bash
# Apple Silicon 맥에서 설치 파일(dmg)을 직접 만든다(#323). GitHub 빌드(release-desktop.yml)의 맥 순서와 같게 둔다.
# 사용법: bash scripts/build-mac-local.sh <미리보기 번호>. 실행 중인 앱은 건드리지 않고 시험도 하지 않는다.
set -euo pipefail
NODE_VERSION=v22.23.1
build="${1:-}"
[[ "$build" =~ ^[0-9]+$ ]] || { echo "미리보기 번호를 적어 주세요. 예: bash scripts/build-mac-local.sh 69"; exit 1; }
[ "$(uname -s) $(uname -m)" = "Darwin arm64" ] || { echo "Apple Silicon 맥에서만 만들 수 있습니다."; exit 1; }
xcode-select -p >/dev/null 2>&1 || { echo "컴파일 도구가 없습니다. xcode-select --install 로 설치한 뒤 다시 실행해 주세요."; exit 1; }

cd "$(dirname "$0")/.."
git diff --quiet HEAD -- package.json || { echo "package.json에 저장하지 않은 변경이 있어 멈춥니다."; exit 1; }
work="$(mktemp -d)"
trap 'rm -rf "$work"; git checkout -q HEAD -- package.json' EXIT

# Homebrew의 Node는 다른 라이브러리에 기대어 앱에 넣으면 켜지지 않을 수 있다. 공식 파일로 설치부터 묶기까지 한다.
echo "[1/5] Node $NODE_VERSION 받기"
name="node-$NODE_VERSION-darwin-arm64"
curl -fsSL -o "$work/$name.tar.gz" "https://nodejs.org/dist/$NODE_VERSION/$name.tar.gz"
curl -fsSL -o "$work/sums" "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
(cd "$work" && grep " $name.tar.gz\$" sums | shasum -a 256 -c -)
tar -xzf "$work/$name.tar.gz" -C "$work"
export PATH="$work/$name/bin:$PATH"

echo "[2/5] 필요한 패키지 설치"
npm ci
node scripts/mark-preview-version.mjs "$build"
echo "[3/5] 앱 만들기"
npm run build
echo "[4/5] 터미널 부품 고치기"
mkdir -p build-resources/mac-node
cp "$work/$name/bin/node" build-resources/mac-node/node
chmod 755 build-resources/mac-node/node node_modules/node-pty/prebuilds/darwin-*/spawn-helper
node scripts/fix-node-pty-mac.mjs
node scripts/check-pty-leak.mjs
echo "[5/5] 설치 파일 묶기"
CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac --arm64 --publish never

dmg="$(ls release/desktop/*preview."$build"*.dmg | head -1)"
target="$HOME/Downloads/$(basename "$dmg" .dmg)-local.dmg"
cp "$dmg" "$target"
shasum -a 256 "$target"
echo "끝났습니다: $target"
