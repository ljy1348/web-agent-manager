# web-agent-manager

Codex CLI·Claude Code·Grok CLI·Antigravity CLI의 **실제 터미널(TUI) 세션**을 웹 한 화면에서 관리하는 셀프 호스팅 도구입니다. 여러 채팅을 동시에 띄워 두고 PC와 휴대폰 어디서든 이어서 대화하고, 권한 요청을 승인하고, 사용량과 작업 상태를 확인할 수 있습니다.

- 각 채팅은 독립된 tmux 세션(Windows는 ConPTY)에서 공식 CLI를 그대로 실행합니다. 흉내 낸 채팅 UI가 아닙니다.
- 대화 내용은 각 CLI가 남기는 기록(JSONL)을 직접 읽어 보여줍니다. WAM DB에는 메시지 본문을 복제하지 않습니다.
- 여러 컴퓨터에 설치한 WAM을 하나의 화면에 연결해 함께 관리할 수 있습니다.

[변경 내역](CHANGELOG.md) · [기여 방법](CONTRIBUTING.md) · [보안 제보](SECURITY.md) · [MIT License](LICENSE)

> **개발 상황**: `main`은 마지막으로 정리한 릴리스 기준입니다. 다음 버전은 [`preview/v…` 브랜치](https://github.com/ljy1348/web-agent-manager/branches)와 [초안 PR](https://github.com/ljy1348/web-agent-manager/pulls)에서 작업하고 있습니다. 설치해서 쓰려면 [Releases](https://github.com/ljy1348/web-agent-manager/releases)의 버전을 권장합니다.

## 주요 기능

| 분야 | 할 수 있는 일 |
| --- | --- |
| 채팅 | 네 CLI의 새 채팅과 기존 세션 이어하기, 채팅 모드 ↔ 실제 터미널 모드 전환, 이미지·파일 첨부, 작업 중 보낸 메시지 대기열, 대화 분기·되감기, 다른 계정·공급자로 이어하기, 슬래시 명령 자동완성 |
| 상태 표시 | 작업 중·권한 요청·리밋 대기와 함께, 답변이 끝난 뒤에도 도는 서브 에이전트를 `뒤에서 작업중`으로 표시 |
| 승인·알림 | 권한 요청·질문·계획 검토를 웹과 휴대폰에서 응답, 작업 완료·권한 요청·사용량 초기화 알림(브라우저·Slack·ntfy·Android 푸시) |
| 에이전트 협업 | 다른 에이전트에게 작업 위임, 자식이 부모에게 질문, 여러 에이전트의 토론과 사용자 끼어들기 |
| 사용량·계정 | 공급자별 주간·5시간 사용량과 초기화 시각, 토큰 통계, 여러 계정(Claude·Codex·Grok), 한도 도달 시 자동 대기 후 재개 |
| 프로젝트·Git | 프로젝트 생성·GitHub clone, 프로젝트 없이 채팅 시작, 파일 탐색·미리보기·편집, 채팅별 worktree, diff·커밋·push, 이슈·PR·Actions |
| 세션 보관 | 채팅 여러 개를 한 번에 백업·삭제, Claude Code가 오래된 기록을 지우기 전 자동 백업, 백업에서 복원 |
| 자동화 | 매일·1회 예약 실행, 권한 요청 자동 승인(기본 꺼짐), 안 쓰는 터미널 자동 종료 |
| 여러 컴퓨터 | 다른 컴퓨터의 WAM을 한 화면에서 관리, 공급자 설정(지침·스킬·훅) 동기화, 프로젝트 이동, 인증 동기화 |
| Windows | WSL 없이 도는 네이티브 노드, 데스크톱 앱, Claude 앱·Codex 앱에서 하던 대화 이어하기 |
| 운영·보안 | 시스템·프로세스 대시보드, 서버 로그 조회, 암호화 전체 백업, MFA·재인증·신뢰 네트워크 |
| 앱 업데이트 | 새 버전 확인과 설치, 패치 버전 자동 업데이트(기본 꺼짐), 치명적인 문제가 있을 때 필수 업데이트 |

공급자마다 지원 범위가 조금씩 다릅니다. 항목별 동작은 [기능 상세](docs/features.md)에 정리했습니다.

## 화면

아래 사진은 예시 데이터로 찍었습니다.

![채팅 화면: 네 공급자의 채팅 목록과 뒤에서 도는 작업 표시](artifacts/readme-chat.png)

| 여러 에이전트의 토론 | 휴대폰에서 권한 승인 |
| --- | --- |
| ![라운드별 의견을 이어 보는 토론 화면](artifacts/ui-discussion-view.png) | <img src="artifacts/readme-mobile-approval.png" alt="휴대폰에서 권한 요청에 답하는 화면" width="300"> |

| 사용량과 운영 대시보드 | GitHub PR 분할 diff |
| --- | --- |
| ![공급자별 사용량과 서버 상태를 보는 대시보드](artifacts/readme-dashboard.png) | ![PR 변경 내용을 좌우로 비교하는 화면](artifacts/readme-pr-diff.png) |

![파일 목록과 Markdown 미리보기](artifacts/ui-file-markdown-preview.png)

## 지원 환경과 검증 현황

| 환경 | 방식 | 실제 사용 확인 |
| --- | --- | --- |
| Linux x86_64 | 소스·압축 배포·Docker·데스크톱(AppImage·deb) | ✅ 확인 |
| Windows 10/11 x64 | 네이티브 노드(WSL 없음), 데스크톱 앱(exe), WSL2 | ✅ 확인(네이티브 노드·데스크톱 앱) |
| Android 6 이상 | WebView 앱(서버 주소 입력) | ✅ 확인 |
| macOS x64·arm64 | 압축 배포·데스크톱(dmg·zip) | ⚠️ 미확인 — 빌드 산출물은 만들지만 실제 Mac에서 실행해 보지 않음 |
| iOS | 전용 앱 없음, 모바일 브라우저(Safari)로 웹 UI 사용 | ⚠️ 미확인 — iPhone·iPad에서 확인해 보지 않음 |

macOS·iOS에서 문제가 있으면 [이슈](https://github.com/ljy1348/web-agent-manager/issues)로 알려 주세요.

**필요한 것**

- Node.js 22 이상(Windows·macOS 데스크톱 앱과 Docker 이미지는 포함)
- 관리할 CLI 중 필요한 것. 아래는 개발에 쓰는 Linux 서버에서 실제로 사용하는 버전입니다(2026-12-23 기준).

| CLI | 사용 중인 버전 | 참고 |
| --- | --- | --- |
| Claude Code | 2.1.355 | |
| Codex CLI | 0.179.0 | |
| Grok CLI | 1.0.116 | |
| Antigravity CLI (`agy`) | 1.6.2 | 1.5.22 이상 필요 |

- Linux·macOS·WSL2: tmux 3.4 이상
- Git, GitHub CLI(`gh`) — GitHub 기능을 쓸 때

Antigravity는 새 채팅과 대화 재개 시 Auto 모드를 요청합니다. 계정이나 [터미널 샌드박스](https://antigravity.google/docs/sandbox/)가 Auto를 지원하지 않으면 기본 모드로 열려 명령마다 승인을 요청할 수 있습니다.

CLI 로그인은 WAM이 토큰을 받는 방식이 아닙니다. 헤더의 키 버튼에서 각 CLI의 공식 로그인 명령을 터미널로 띄우고, 인증 URL만 화면에 보여줍니다.

## 설치

설치 방식별 자세한 안내는 [설치 문서](docs/installation.md)를 봅니다.

### Docker (Linux 서버)

앱과 Node.js·tmux·Git·GitHub CLI·Codex CLI·Claude Code·Grok CLI가 함께 들어 있는 이미지입니다. 이미지의 CLI는 고정된 버전이라, 로그인한 뒤 대시보드의 CLI 버전에서 업데이트하는 것을 권장합니다. Antigravity CLI는 들어 있지 않습니다.

```bash
docker compose up -d --build
```

`http://localhost:4317`에 접속해 첫 관리자 계정을 만듭니다.

### 압축 배포 (Linux·macOS·Windows)

[Releases](https://github.com/ljy1348/web-agent-manager/releases)에서 운영체제에 맞는 zip을 받아 풀고 설치 스크립트 하나만 실행합니다. 의존성 설치, 관리자 생성, 스킬·MCP 연결 확인, 서버 실행까지 이어집니다.

| 운영체제 | 실행할 파일 |
| --- | --- |
| Linux | `./setup.sh` |
| macOS | `setup.command` |
| Windows(네이티브, WSL 없음) | `setup-windows-native.cmd` |
| Windows(WSL2) | `setup-windows.cmd` |

설치한 뒤에는 `설정 → 운영 → 앱 업데이트`에서 새 버전을 확인하고 바로 설치할 수 있습니다. 자세한 동작은 [앱 업데이트](docs/operations/app-update.md)를 참고하세요.

### Windows 데스크톱 앱

설치형(`web-agent-manager Setup <버전>.exe`) 또는 압축만 풀면 되는 zip을 실행하고, 첫 화면에서 고릅니다.

- **이 PC에서 WAM 실행**: Node.js 설치 없이 앱 안에서 서버를 띄웁니다. 창을 닫으면 트레이에 남고, 로그온 시 자동 시작을 켤 수 있습니다.
- **다른 WAM에 접속**: 다른 컴퓨터나 WSL2에서 도는 WAM을 여는 창으로 씁니다.

직접 빌드하려면 Windows PC에서 저장소를 받은 뒤 `packaging\build-desktop-windows.cmd`를 실행합니다.

### 소스에서 실행

```bash
npm ci
npm run build

export WEB_AGENT_MANAGER_ADMIN_USERNAME='관리자 아이디'
export WEB_AGENT_MANAGER_ADMIN_PASSWORD='12자 이상의 비밀번호'
npm run admin:create
unset WEB_AGENT_MANAGER_ADMIN_PASSWORD

npm start   # 기본 포트 4317
```

환경변수는 [.env.example](.env.example)을 참고합니다. 개발 서버는 `npm run dev`입니다.

### Android 앱

`android/`에서 APK를 빌드해 설치하고, 첫 실행 때 WAM 서버 주소를 입력합니다. 홈 화면 사용량 위젯과 FCM 푸시(본인 Firebase 프로젝트로 빌드 시)를 지원합니다. 자세한 내용은 [android/README.md](android/README.md)를 봅니다.

## 처음 사용하기

1. 첫 접속에서 관리자 계정을 만들고 로그인합니다.
2. 로그인되지 않은 CLI가 있으면 인증 창이 열립니다. 각 CLI 로그인을 마칩니다.
3. 상단 연동 알림이 뜨면 눌러서 WAM 스킬과 MCP를 연결합니다.
4. 프로젝트를 추가(새 폴더·기존 폴더·GitHub clone)하고 채팅을 시작합니다.
5. 다른 컴퓨터에도 WAM을 설치했다면 `설정 → 컴퓨터 연결`에서 연결하면 `컴퓨터` 탭이 나타납니다([여러 컴퓨터 연결](docs/operations/connected-computers.md)).

관리자는 `설정 → 운영 → 권한 요청 및 시작 화면`에서 **권한 요청 자동 승인**을 켤 수 있습니다. 기본값은 꺼짐입니다. 켜면 모든 프로젝트와 채팅의 명령 실행, 파일 변경, MCP 호출을 별도 확인 없이 허용하므로 신뢰하는 환경에서만 사용하세요. 질문과 선택지는 직접 답하며 폴더 신뢰와 업데이트는 따로 설정합니다.

## 문서

| 문서 | 내용 |
| --- | --- |
| [기능 상세](docs/features.md) | 분야별 전체 기능과 동작 방식 |
| [설치](docs/installation.md) | Docker·압축 배포·데스크톱·Android·소스 설치 상세 |
| [운영 배포와 환경 설정](docs/operations/deployment.md) | 환경변수·신뢰 네트워크, 배포 점검, systemd·자동 재시작, Slack |
| [여러 컴퓨터 연결](docs/operations/connected-computers.md) | 연결, 설정 동기화, 프로젝트 이동, 인증 동기화, Windows 노드 |
| [앱 업데이트](docs/operations/app-update.md) | 새 버전 확인·설치, 자동 패치, 필수 업데이트 지정 방법 |
| [에이전트 세션 연동](docs/agent-integration.md) | 스킬·MCP, 다른 에이전트에게 위임·질문, 에이전트 토론 |
| [보안 경계](docs/security-model.md) | 권한 구분, 파일·네트워크·자격증명 보호 |
| [개발 구조와 검증](docs/development.md) | 코드 구조, 테스트 명령, 호환성 주의 |
| [docs/operations](docs/operations) | 백업·복구, 자격증명 vault, 로그인 보안, PR 자동 병합 등 운영 절차 |
| [CODETREE.md](CODETREE.md) | 주요 파일·함수와 역할 목록 |

## 개발

```bash
npm run dev        # 개발 서버
npm run verify     # 타입 검사·단위 테스트·빌드
npm run test:ui    # Playwright 화면 테스트
```

자세한 구조와 검증 범위는 [개발 구조와 검증](docs/development.md)을 봅니다.

## 보안 요약

- 로그인 세션·CSRF, 선택적 TOTP MFA, 중요한 작업 전 재인증을 사용합니다.
- 삭제·PR 머지처럼 되돌릴 수 없는 작업은 신뢰 네트워크(내부망·VPN)와 인증된 앱 기기에서 허용하고, 외부망에서는 MFA로 본인 확인해야 허용합니다.
- `.env` 같은 민감 파일, 전체 백업, 웹훅 설정, MFA 등록은 MFA로 확인해도 외부망에서 막습니다.
- 각 CLI의 인증 파일·토큰은 읽거나 화면에 보여주지 않습니다. WAM이 직접 받은 자격증명(Slack·MCP·webhook)은 암호화 vault에만 보관합니다.
- 외부에 공개할 때는 HTTPS reverse proxy 뒤에 두고 `WEB_AGENT_MANAGER_PUBLIC_URL`을 실제 주소로 지정합니다.

전체 내용은 [보안 경계](docs/security-model.md), 취약점 제보는 [SECURITY.md](SECURITY.md)를 봅니다.

## 호환성 주의

공급자 CLI의 기록 형식과 TUI 화면은 CLI 업데이트에 따라 바뀔 수 있습니다. 사용량을 읽지 못하면 0으로 바꾸지 않고 마지막 정상 값과 상태 표시를 유지합니다.
