#!/bin/sh
# Antigravity CLI를 Google 공식 주소에서 받아 홈 볼륨에 설치한다. Google 약관이 재배포를 허락하지 않아 이미지에는 넣지 않는다(#285).
set -eu

VERSION=1.6.5
BUILD=1.6.5-6320729260687360
TARGET="$HOME/.local/bin/agy"

# 이미 있으면 그대로 둔다. 그 뒤로는 런타임 카드나 agy가 스스로 업데이트한다.
[ ! -e "$TARGET" ] || exit 0

case "$(uname -m)" in
  x86_64|amd64)
    file=linux-x64/cli_linux_x64.tar.gz
    sha512=3b9749fb83e1b10b22aa168449467d417b216a1dac595d574453f86c7f8022c46004381f9d5bf8898b44dd5bbc6cbacc9abc3c4b338dbcafb02f4962f36bb1f8 ;;
  aarch64|arm64)
    file=linux-arm/cli_linux_arm64.tar.gz
    sha512=e9133262ff02b247489eca683d912334033875cc86e59300fcaa237b84696d7b66de345a69abdec01fa15a7fd4876abbd4d87347f06a8128ff891e89c664984e ;;
  *) echo "Antigravity CLI: 지원하지 않는 CPU입니다($(uname -m))." >&2; exit 1 ;;
esac

mkdir -p "$HOME/.local/bin"
# 다 받고 검사한 뒤 한 번에 옮겨, 도중에 꺼져도 깨진 파일이 남지 않게 한다.
rm -rf "$HOME/.local/bin/.agy-install."*
staging=$(mktemp -d "$HOME/.local/bin/.agy-install.XXXXXX")
trap 'rm -rf "$staging"' EXIT

echo "Antigravity CLI $VERSION을 내려받습니다."
if ! curl --fail --silent --show-error --location --retry 3 --output "$staging/agy.tar.gz" "https://storage.googleapis.com/antigravity-public/antigravity-cli/$BUILD/$file"; then
  echo "Antigravity CLI를 내려받지 못했습니다. 컨테이너를 다시 시작하면 다시 시도합니다." >&2
  exit 1
fi
if ! echo "$sha512  $staging/agy.tar.gz" | sha512sum -c - >/dev/null 2>&1; then
  echo "내려받은 Antigravity CLI가 정해 둔 파일과 달라 설치하지 않았습니다." >&2
  exit 1
fi
tar -xzf "$staging/agy.tar.gz" -C "$staging" antigravity
chmod 0755 "$staging/antigravity"
mv "$staging/antigravity" "$TARGET"
echo "Antigravity CLI $VERSION을 설치했습니다."
