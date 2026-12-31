#!/usr/bin/env bash
set -euo pipefail

# 배포 zip(npm run release:package)에서는 packaging/ 스크립트들이 zip 최상위로 평평하게
# 풀려 이 파일 위치 = 앱 루트이지만, git 저장소를 그대로 쓰면 이 파일은 여전히 packaging/
# 안에 있다. package.json이 옆에 없으면 한 단계 위(저장소 루트)를 앱 루트로 본다.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "$SCRIPT_DIR/package.json" ]]; then
  ROOT_DIR="$SCRIPT_DIR"
else
  ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
fi

# Debian/Ubuntu·root·apt-get이 모두 갖춰진 경우에만 apt로 자동 설치한다 — 그 밖의
# 환경(macOS, 비root, apt 없는 배포판)에서는 임의로 시스템을 건드리지 않고 안내만 한다.
APT_UPDATED=0
can_apt_install() {
  [[ "$(uname -s)" == "Linux" ]] && [[ "$(id -u)" -eq 0 ]] && command -v apt-get >/dev/null 2>&1
}
apt_update_once() {
  [[ "$APT_UPDATED" -eq 0 ]] || return 0
  apt-get update -qq
  APT_UPDATED=1
}
apt_install_once() {
  apt_update_once
  apt-get install -y --no-install-recommends "$@" >/dev/null
}

# 필수 실행 파일이 PATH에 있는지 확인한다. 없고 apt로 자동 설치 가능하면 바로 설치하고,
# 아니면 설치 안내와 함께 중단한다.
require_command() {
  local command_name="$1"
  local apt_package="$2"
  local install_hint="$3"
  if command -v "$command_name" >/dev/null 2>&1; then return; fi
  if [[ -n "$apt_package" ]] && can_apt_install; then
    printf '%s\n' "$command_name이(가) 없어 apt로 자동 설치합니다: $apt_package"
    apt_install_once "$apt_package"
    if command -v "$command_name" >/dev/null 2>&1; then return; fi
  fi
  printf '%s\n' "$command_name 명령이 필요합니다. $install_hint" >&2
  exit 1
}

# Debian/Ubuntu 기본 apt 저장소의 nodejs는 보통 22보다 낮아(예: Ubuntu 24.04 기본은 18)
# 그냥 apt install로는 버전 요구사항을 못 맞춘다. NodeSource 공식 22.x 저장소를 등록한
# 뒤에 설치한다.
ensure_node() {
  if command -v node >/dev/null 2>&1 && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
    return
  fi
  if can_apt_install; then
    printf '%s\n' "Node.js 22 이상이 없어 NodeSource 저장소로 자동 설치합니다."
    apt-get install -y --no-install-recommends ca-certificates curl gnupg >/dev/null
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
    apt-get install -y --no-install-recommends nodejs >/dev/null
  fi
  if ! command -v node >/dev/null 2>&1; then
    printf '%s\n' "Node.js 22 이상을 설치하세요: https://nodejs.org/" >&2
    exit 1
  fi
  if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
    printf '%s\n' "Node.js 22 이상이 필요합니다. 현재 버전: $(node --version)" >&2
    exit 1
  fi
}
ensure_node
require_command npm "" "Node.js 22 이상을 설치하세요: https://nodejs.org/"
if [[ "$(uname -s)" == "Darwin" ]]; then
  require_command tmux "" "Homebrew 사용 시: brew install tmux"
else
  require_command tmux tmux "Debian/Ubuntu 사용 시: sudo apt install tmux"
fi
require_command git git "Debian/Ubuntu 사용 시: sudo apt install git"
# Debian/Ubuntu 기본 apt 저장소의 gh는 오래된 경우가 많아, 앱이 쓰는 최신 플래그
# (예: gh auth login --skip-ssh-key)를 못 알아듣고 실패한다(실측). --help 출력으로
# 지원 여부를 확인해, 없으면 GitHub 공식 apt 저장소를 등록하고 최신 버전을 설치한다.
ensure_gh() {
  if command -v gh >/dev/null 2>&1 && gh auth login --help 2>&1 | grep -q -- "--skip-ssh-key"; then
    return
  fi
  if can_apt_install; then
    printf '%s\n' "gh가 없거나 오래되어 GitHub 공식 저장소로 자동 설치합니다."
    apt-get install -y --no-install-recommends ca-certificates curl wget gnupg >/dev/null
    install -d -m 755 /etc/apt/keyrings
    wget -qO /etc/apt/keyrings/githubcli-archive-keyring.gpg https://cli.github.com/packages/githubcli-archive-keyring.gpg
    chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list
    apt-get update -qq
    apt-get install -y --no-install-recommends gh >/dev/null
  fi
  if ! command -v gh >/dev/null 2>&1; then
    printf '%s\n' "GitHub CLI(gh)를 설치하세요: https://cli.github.com/" >&2
    exit 1
  fi
  if ! gh auth login --help 2>&1 | grep -q -- "--skip-ssh-key"; then
    printf '%s\n' "설치된 GitHub CLI(gh)가 오래되어 gh auth login --skip-ssh-key를 지원하지 않습니다. GitHub 로그인이 실패하므로 최신 버전을 설치하세요: https://cli.github.com/" >&2
    exit 1
  fi
}
ensure_gh
# node-pty 등 네이티브 모듈은 이 환경용 prebuild가 없으면 npm이 그 자리에서 컴파일을
# 시도한다(실측: linux-x64인데도 prebuild 미존재로 빌드 전환). 미리 확인해 gyp 에러
# 대신 명확한 안내를 주거나(가능하면) 바로 설치한다.
require_command python3 python3 "Debian/Ubuntu 사용 시: sudo apt install python3"
require_command make build-essential "Debian/Ubuntu 사용 시: sudo apt install build-essential"
require_command g++ build-essential "Debian/Ubuntu 사용 시: sudo apt install build-essential"

# 화면 없는 리눅스 서버에는 AI 브라우저가 쓰는 라이브러리와 한글 글꼴이 없을 때가 많다. 브라우저를 쓰지 않으면 없어도 되므로 설치를 멈추지 않는다(#328).
ensure_browser_libraries() {
  [[ "$(uname -s)" == "Linux" ]] || return 0
  local entry file package installed; local -a missing=()
  installed="$({ ldconfig -p || /sbin/ldconfig -p; } 2>/dev/null || true)"
  for entry in libnss3.so:libnss3 libasound.so.2:libasound2 libatk-1.0.so.0:libatk1.0-0 libatk-bridge-2.0.so.0:libatk-bridge2.0-0 libcups.so.2:libcups2 libgbm.so.1:libgbm1 \
    libxkbcommon.so.0:libxkbcommon0 libpango-1.0.so.0:libpango-1.0-0 libcairo.so.2:libcairo2 libXcomposite.so.1:libxcomposite1 libXdamage.so.1:libxdamage1 libXfixes.so.3:libxfixes3 libXrandr.so.2:libxrandr2; do
    file="${entry%%:*}"; package="${entry#*:}"
    if grep -qF "$file " <<<"$installed"; then continue; fi
    # 목록을 받아야 이 버전의 이름을 알 수 있다.
    if can_apt_install; then apt_update_once || true; fi
    # Ubuntu 24.04부터는 이름이 바뀌었고, 옛 이름으로는 설치되지 않는 것이 있다.
    if apt-cache show "${package}t64" >/dev/null 2>&1; then package="${package}t64"; fi
    missing+=("$package")
  done
  if ! command -v fc-list >/dev/null 2>&1 || [[ -z "$(fc-list :lang=ko 2>/dev/null)" ]]; then missing+=(fonts-noto-cjk); fi
  [[ "${#missing[@]}" -gt 0 ]] || return 0
  if can_apt_install; then
    printf '%s\n' "AI 브라우저에 필요한 패키지를 apt로 설치합니다: ${missing[*]}"
    if apt_install_once "${missing[@]}"; then return 0; fi
  fi
  printf '%s\n' "AI 브라우저를 쓰려면 다음 패키지가 필요합니다. 쓰지 않으면 없어도 됩니다." "Debian/Ubuntu 사용 시: sudo apt install ${missing[*]}" >&2
}
ensure_browser_libraries

cd "$ROOT_DIR"
PACKAGE_VERSION="$(node -p "require('./package.json').version")"
# 업데이트 도중 꺼져 dist가 치워져 있으면 먼저 되돌린다(#118).
node start-server.mjs --restore-only
if [[ -f dist/server/src/server/index.js ]]; then
  printf '%s\n' "web-agent-manager v${PACKAGE_VERSION} production 의존성을 설치합니다."
  npm ci --omit=dev
else
  # 배포 zip과 달리 git 저장소는 dist/가 미리 빌드돼 있지 않다 — devDependencies까지
  # 설치해 소스를 직접 빌드한다.
  printf '%s\n' "빌드된 dist/가 없어 web-agent-manager v${PACKAGE_VERSION}을 소스에서 빌드합니다."
  npm ci
  npm run build
fi
mkdir -p data
chmod 700 data
export WEB_AGENT_MANAGER_DATA_DIR="${WEB_AGENT_MANAGER_DATA_DIR:-${MYAGENT_DATA_DIR:-$ROOT_DIR/data}}"
printf '%s\n' "설치된 Claude·Codex 연동을 확인합니다."
node dist/server/scripts/install-agent-integrations.js
printf '\n%s\n' "설치 완료"
printf '%s\n' "개별 실행: ./create-admin.sh 후 ./run.sh"
