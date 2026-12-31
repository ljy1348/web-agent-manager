# 설치

설치 방식별 상세 안내다. 빠른 시작은 [README](../README.md#설치)를 본다.

## CLI 인증

CLI 인증은 앱이 토큰을 받는 방식이 아니다. 관리자가 헤더의 키 버튼을 누르면 서비스 사용자 권한으로 `codex login --device-auth`, `claude auth login --claudeai`, `gh auth login --web` 공식 흐름을 PTY에서 시작한다. 화면에는 CLI 출력과 인증 URL만 중계하고 토큰·CLI 설정 파일 내용은 읽거나 DB에 저장하지 않는다.
## Docker

Docker만 설치된 Linux 서버에서는 앱과 Node.js 22, tmux, Git, GitHub CLI, Codex CLI, Claude Code, Grok CLI가 함께 들어 있는 이미지를 사용할 수 있다. 이미지의 CLI는 고정된 버전이며, 로그인한 뒤 대시보드의 런타임 카드에서 업데이트할 수 있다. Antigravity CLI(약 130MB)는 Google 약관이 재배포를 허락하지 않아 이미지에 넣지 않고, 컨테이너를 처음 켤 때 Google 공식 주소에서 고정된 버전을 받아 SHA-512를 확인한 뒤 `wam-home` 볼륨에 설치한다. 받는 동안에도 서버는 쓸 수 있고 결과는 `docker compose logs`에 나온다. 받지 않으려면 `WEB_AGENT_MANAGER_INSTALL_ANTIGRAVITY=0`을 지정한다(#285).

```bash
docker compose up -d --build
```

`http://localhost:4317`에 접속해 첫 관리자 계정을 만든다. 서버를 실행한 사람인지 확인하는 설정 코드는 `docker compose logs`에 나온다(#254). 포트는 기본으로 `127.0.0.1`에만 열리며, 다른 기기에서 직접 접속하려면 `WEB_AGENT_MANAGER_BIND=0.0.0.0`을 지정한다. 로그인하면 인증되지 않은 CLI의 인증 관리 창이 자동으로 열리며, 이후 상단 연동 알림에서 Codex·Claude 전역 스킬과 `web-agent-manager` MCP를 연결할 수 있다. GitHub 인증을 마치면 GitHub 탭의 저장소 목록에서 프로젝트를 바로 만들 수 있다.

Compose는 WAM DB·로그를 `wam-data`, clone 프로젝트를 `wam-projects`, 네 CLI의 사용자 설정(Antigravity는 실행 파일도)을 `wam-home` 볼륨에 보존한다. 호스트 프로젝트를 직접 노출하려면 `wam-projects:/workspace`를 `/호스트/경로:/workspace` bind mount로 바꾸되 컨테이너 서비스 UID `10001`의 읽기·쓰기 권한을 준비해야 한다. Docker socket과 `privileged` 권한은 사용하지 않는다. 외부 주소로 서비스할 때는 `WEB_AGENT_MANAGER_PUBLIC_URL`을 실제 HTTPS origin으로 지정한다.

`v*` 태그 push와 수동 실행 때 `.github/workflows/docker-image.yml`에서(main 머지마다 빌드하지 않는다. `latest`는 태그 빌드와 main 수동 실행에서 갱신된다) linux/amd64·linux/arm64 이미지를 빌드해 `ghcr.io/<소유자>/web-agent-manager-app`에 게시한다. 비공개 저장소에서는 공개 이미지를 덮어쓰지 않도록 `web-agent-manager-app-private`로 따로 게시한다. builder는 런타임 `/app`과 구분되는 전용 경로를 사용해 공개 산출물의 빌드 머신 절대 경로 검사를 유지한다. Actions 저장 공간이 빌드마다 누적되지 않도록 Docker 캐시는 최종 이미지 레이어 중심의 `mode=min`으로 내보내고 별도 Buildx 기록 아티팩트는 만들지 않는다.

## 압축 배포

`npm run release:package`는 production 빌드와 CycloneDX SBOM, SHA-256 체크섬을 포함한 다음 배포 파일을 `release/archives/`에 만든다(`<버전>`은 `package.json`의 현재 버전, 예: `0.5.1`).

- `web-agent-manager-server-v<버전>-linux-x64.zip`
- `web-agent-manager-server-v<버전>-macos-x64.zip`
- `web-agent-manager-server-v<버전>-macos-arm64.zip`
- `web-agent-manager-server-v<버전>-windows-wsl-x64.zip`
- `web-agent-manager-server-v<버전>-windows-x64.zip` (Windows 네이티브 노드: `setup-windows-native.cmd`)
- `web-agent-manager-sbom.cdx.json`
- `SHA256SUMS`

압축 해제 후 Linux는 `./setup.sh`, macOS는 `setup.command`, Windows는 `setup-windows.cmd` 하나만 실행하면 production 의존성 설치, 관리자 생성, Codex·Claude 스킬/MCP 연결 확인 후 서버 실행까지 이어진다. 고급 운영에서는 기존 `install`, `create-admin`, `run` 스크립트를 단계별로 사용할 수 있다. Windows는 두 가지다. `setup-windows.cmd`는 tmux·Unix socket을 쓰는 WSL2 설치이고, `windows-x64` 압축의 `setup-windows-native.cmd`는 WSL 없이 Windows에서 바로 도는 네이티브 노드 설치다([Windows 노드](operations/connected-computers.md#windows-순정-pc-노드)). 각 대상 OS에 Node.js 22 이상과 tmux가 먼저 설치돼 있어야 하며, 설치 스크립트가 해당 OS에서 native Node 의존성을 설치한다.

압축 배포로 설치한 서버와 macOS·Windows 데스크톱 앱은 화면에서 새 버전을 받아 스스로 교체할 수 있다. v0.8.2 이하에는 이 기능이 없으므로 한 번은 새 zip을 설치 폴더에 덮어 풀고 설치 스크립트를 다시 실행해야 한다. [앱 업데이트](operations/app-update.md)

## Electron 데스크톱

macOS 앱은 Windows 앱처럼 Node를 포함해 더블클릭으로 켜지고, 첫 실행에서 "이 PC에서 WAM 실행"과 "다른 WAM에 접속"을 고른다. 이 PC에서 실행하면서 창에는 메인 WAM을 열려면 `WAM` 메뉴나 메뉴 막대 아이콘에서 `메인 WAM 보기`를 고른다(#300). 이 PC에서 실행하려면 tmux(`brew install tmux`)와 사용할 터미널용 CLI가 필요하다. Homebrew에서는 `brew install --cask claude-code codex antigravity-cli`로 설치한다. 데스크톱 앱과 이름·위치가 달라 함께 써도 된다. 이렇게 설치한 CLI는 WAM의 업데이트 버튼도 `brew upgrade --cask`를 쓴다. 창을 닫거나 ⌘Q를 눌러도 메뉴 막대에 남아 계속 돈다. 완전히 끄려면 메뉴 막대 아이콘의 `종료`나 앱 메뉴의 `완전히 종료`를 누른다. 메뉴 막대 아이콘(Windows는 트레이)의 `절전 방지`를 켜면 화면은 꺼져도 컴퓨터는 깨어 있다. 기본은 꺼짐이고, 덮개를 닫거나 직접 절전을 누르는 것은 막지 못한다. 개발자 인증을 받지 않은 앱이라 macOS가 막으면 `xattr -dr com.apple.quarantine /Applications/web-agent-manager.app`을 실행한다.

Electron 패키지는 production 서버와 같은 웹 UI를 포함해 기능이 분기되지 않는다. 첫 실행에서 관리자 계정을 만들고, 설치된 Codex·Claude CLI가 있으면 스킬과 `web-agent-manager` MCP 연결도 자동 보정한다. Linux 패키지는 시스템 Node.js 22와 tmux가 필요하다.

```bash
npm run desktop
npm run desktop:package
```

맥(Apple Silicon)이나 윈도우의 Git Bash에서는 저장소를 받은 뒤 `bash scripts/build-desktop-local.sh`로 GitHub 빌드와 같은 앱을 만들 수 있다. GitHub CLI 로그인이 필요하고, 맥에는 Xcode 명령줄 도구도 있어야 한다. 결과는 `release/local`에 놓이고, 이 컴퓨터에 설치된 앱의 [업데이트로도 받을 수 있다](operations/app-update.md#이-컴퓨터에서-만든-앱으로-업데이트). 맥에서는 `--all`을 붙이면 윈도우(x64)와 리눅스(x64) 앱까지 모두 만든다. Rosetta, Docker, wine은 필요 없다. 저장소에 올릴 권한이 있으면 `--publish`로 세 앱을 만들어 미리보기 하나로 공개할 수 있다. 공개하려면 커밋을 먼저 푸시해야 한다. GitHub 빌드와 달리 완성된 앱을 켜 보는 확인은 하지 않으므로 정식 버전은 GitHub에서 만든다.

[릴리스 페이지](https://github.com/ljy1348/web-agent-manager/releases)에는 파일마다 설명이 함께 나온다. 보통은 아래 표의 설치 파일 하나만 받으면 된다.

| 컴퓨터 | 설치 파일 | 설치 없이 쓰는 포터블 |
| --- | --- | --- |
| Windows | `web-agent-manager.Setup.<버전>.exe` | `web-agent-manager-<버전>-windows-portable.zip` |
| Mac (Apple Silicon, M1 이후) | `web-agent-manager-<버전>-mac-apple-silicon.dmg` | 없음 |
| Mac (Intel) | `web-agent-manager-<버전>-mac-intel.dmg` | 없음 |
| Linux | `web-agent-manager_<버전>_amd64.deb` | `web-agent-manager-<버전>-linux-portable.AppImage` |

이름이 `-mac.zip`으로 끝나는 파일은 앱의 업데이트 버튼이 받는 파일이다. `web-agent-manager-server-`로 시작하는 파일은 터미널로 서버만 설치할 때 쓴다(#178).

직접 빌드한 설치 파일은 `release/desktop/`에 생성된다. `.github/workflows/release-desktop.yml`은 태그 또는 수동 실행 시 Linux x64 AppImage·deb, macOS Intel x64·Apple Silicon arm64 dmg·zip, Windows x64 NSIS·zip(압축만 풀어 바로 실행, 매번 임시 폴더에 푸는 portable 대신 #157)을 각 운영체제 runner에서 빌드한다. macOS는 네이티브 모듈 아키텍처를 보장하기 위해 Intel과 Apple Silicon runner를 분리하며, 태그 빌드는 GitHub 자산 이름에 맞게 공백을 점으로 정규화하고 파일명의 중복을 검사한 뒤 해당 GitHub Release에 산출물과 전체 체크섬을 자동 첨부한다. Release에 복사된 뒤 중복이 되는 Actions 중간 아티팩트는 1일만 보존한다. Windows Electron 설치 파일(NSIS·zip)은 첫 실행에 "이 PC에서 WAM 실행"과 "다른 WAM에 접속"을 고른다(#156). "이 PC에서 WAM 실행"은 설치 파일에 함께 넣은 Node 22(`node.exe`)로 서버를 앱 안에서 띄워 Node를 따로 설치할 필요가 없고, 포트·다른 컴퓨터 접속 허용(Tailscale·사설망 주소)을 창에서 고른 뒤 관리자 계정을 만든다. 창을 닫으면 트레이에 남아 서버가 계속 돌고, 트레이 메뉴에서 열기·접속 주소 복사·로그온 시 자동 시작·종료를 한다. 같은 포트를 다른 프로그램(터미널로 설치한 WAM 등)이 쓰고 있으면 시작하지 않고 안내한다. 메뉴의 `WAM → 시작 방식 변경`으로 바꾼다(`npm run test:desktop-local`로 Linux에서 실제 Electron 검증). "다른 WAM에 접속"은 중계 모드로, 처음 실행하면 서버 주소 입력 화면이 나오고, `/health`와 초기 설정 상태로 WAM인지 확인한 뒤 주소를 저장해 다음부터 바로 접속한다(다른 컴퓨터의 WAM, 같은 PC의 WSL2 서버 모두 가능). 서버가 꺼져 있으면 오류와 함께 입력 화면으로 돌아가고, 메뉴의 `연결 → 연결 서버 변경`으로 주소를 바꾼다. 암호화되지 않은 HTTP 공개 주소에는 경고를 표시한다. `WEB_AGENT_MANAGER_SERVER_URL`을 지정하면 그 주소를 우선하며, Linux·macOS에서도 `WEB_AGENT_MANAGER_DESKTOP_MODE=remote`로 중계 모드를 켤 수 있다(`npm run test:desktop`으로 실제 Electron 검증, Electron 바이너리 필요). Actions 아티팩트 저장 한도 등으로 CI 빌드를 쓸 수 없으면, Windows PC에서 저장소를 clone한 뒤 `packaging\build-desktop-windows.cmd`를 더블클릭해 같은 단계(`npm ci` → `npm run build` → 서버용 `node.exe` 복사 → `electron-builder --win`)로 직접 빌드한다(Node 22 x64 필요, 결과는 `release\desktop\`의 설치형 exe와 zip). 현재 데스크톱 산출물에는 플랫폼 코드 서명을 적용하지 않으므로 운영체제의 미확인 게시자 경고가 표시될 수 있다. 수동 실행에서는 `all`·`windows`·`mac` 중 빌드할 플랫폼을 고를 수 있다.

## Android WebView 앱

`android/`는 서버와 별도로 설치하는 Android 6(API 23) 이상 클라이언트다. 첫 실행에서 web-agent-manager 서버 주소를 입력하면 기존 웹 로그인과 모바일 UI를 그대로 사용한다. 상태바·화면 컷아웃·하단 내비게이션바·화면 키보드의 실제 여백은 네이티브 Activity가 반영해 웹 헤더·채팅 입력창과 겹치지 않게 한다. 설정 톱니는 드래그하면 가까운 좌우 가장자리에 붙고 위치를 저장하며, 길게 누르거나 설정의 `설정 버튼 숨기기`를 선택하면 작은 가장자리 복원 탭으로 접힌다. 동일 서버에서 내려받은 파일은 로그인 쿠키를 유지한 채 시스템 공용 `Downloads` 폴더에 저장해 `내 파일 > 다운로드`에서 바로 확인할 수 있다. HTTPS는 모든 호스트에 허용하고, 평문 HTTP는 앱 코드에서 loopback·RFC1918·CGNAT(Tailscale 포함)·IPv6 ULA/link-local·`.local`·`.lan` 주소로 제한한다. 인증서 오류를 무시하는 코드는 없으며 설정 서버 밖 링크는 시스템 브라우저로 연다.

Android 앱 버전은 서버 패키지와 같은 버전(현재 `1.0.0`, versionCode 22)을 쓴다. CI는 공식 Gradle wrapper JAR과 배포 ZIP 체크섬을 검증한 뒤 API 36에서 debug·release 빌드와 lint를 실행한다. Android 소스와 Gradle 구성은 저장소에 포함하지만 공개 GitHub Release에는 서명 APK를 자동 첨부하지 않는다. 기본 `assembleRelease` 결과는 서명되지 않으며 실제 배포 APK는 운영자가 별도 release signing 환경에서 생성해야 한다. keystore·비밀번호·Firebase 설정 파일은 저장소와 릴리즈 자산에 포함하지 않는다.

```bash
cd android
./gradlew assembleDebug
```

설치 가능한 개발 APK는 `android/app/build/outputs/apk/debug/app-debug.apk`에 생성된다. FCM 알림을 원하면 사용자가 자신의 Firebase 프로젝트에 Android 패키지 `com.webagentmanager.android`를 등록하고 `google-services.json`을 넣어 앱을 직접 빌드한다. 중앙 WAM 서버에도 같은 프로젝트 ID와 서버 전용 발송 자격증명을 설정한다. 배포용 release APK는 사용자가 별도 서명 키로 서명하며 키·Firebase 설정 파일은 저장소에 커밋하지 않는다. 자세한 절차는 [android/README.md](../android/README.md)와 [개인 FCM 빌드 안내](../docs/operations/android-fcm-self-build.md)를 따른다.

홈 화면에 `웹 에이전트 관리자` 위젯을 추가하면 크기에 따라 다음처럼 바뀐다.

- 1×1: 계정 하나의 사용량을 표시하며 위아래 스와이프로 전환
- 2×1: 계정마다 한 줄씩 이름·사용률·남은 시간 표시
- 1×2: 이름 아래에 사용률과 남은 시간(큰 단위만) 표시
- 2×2 이상: 계정 목록과 서버 CPU·RAM 사용률 표시

추가한 계정은 설정에서 붙인 이름으로 표시하고, 사용률이 95% 이상이면 색이 바뀐다.

위젯은 WebView의 로그인 쿠키로 읽기 전용 `/api/mobile/widget`을 호출한다. 앱에서 먼저 로그인해야 하며, 30분 주기와 `↻` 버튼·페이지 로드 시점에 갱신한다.

외부망에서도 2단계 인증(MFA)을 켜고 인증 코드로 본인 확인하면 삭제·PR 머지 같은 작업을 할 수 있다. `.env` 같은 민감한 파일 열람·전체 백업 같은 내부망 전용 기능까지 외부에서 사용하려면 먼저 내부망 또는 VPN 주소에서 관리자 로그인 후 설정의 `이 기기 앱 인증`을 누른다. 서버는 Android Keystore의 P-256 공개키만 등록하고, 앱에서 외부 HTTPS URL로 바꾸면 2분짜리 1회성 challenge와 실제 접속 origin을 함께 서명해 그 origin에 새 HttpOnly 웹 세션을 발급하면서 내부망 capability를 함께 부여한다. 내부 URL의 쿠키·개인키·로그인 비밀번호·영구 bearer 토큰은 외부 주소나 WebView로 복사하지 않는다. 사용자가 명시적으로 로그아웃한 뒤에는 자동 재로그인하지 않으며, 설정에서 `연결`을 다시 누르면 해당 주소의 기기 로그인을 한 번 재시도한다. 필요 없어진 기기는 설정의 `이 기기 인증 해제`로 모든 세션 권한을 즉시 회수한다.

## 소스 설치

```bash
npm ci
npm run build
```


관리자 계정은 비밀번호 값을 명령 인자로 넘기지 않고 환경변수로 전달해 생성한다.

```bash
export WEB_AGENT_MANAGER_ADMIN_USERNAME='관리자 아이디'
export WEB_AGENT_MANAGER_ADMIN_PASSWORD='12자 이상의 비밀번호'
npm run admin:create
unset WEB_AGENT_MANAGER_ADMIN_PASSWORD
```

개발 서버:

```bash
npm run dev
```

Vite 개발 서버에 별도 도메인으로 접근할 때는 `WEB_AGENT_MANAGER_DEV_ALLOWED_HOSTS`에 쉼표로 구분해 추가한다. 선행 점이 있는 값(예: `.example.com`)은 루트 도메인과 하위 도메인을 함께 허용하며, `localhost`와 IPv4·IPv6 리터럴 주소는 Vite 기본 정책을 따른다.

프로덕션 서버:

```bash
npm start
```
