# 에이전트 세션 연동

서버가 시작되면 등록된 각 프로젝트의 `.agents/skills`와 `.claude/skills`에 중앙 스킬 symlink를 만든다. 기존 파일이나 다른 대상의 링크는 덮어쓰지 않는다. 관리자로 로그인하면 설치된 공급자 CLI 중 전역 스킬이나 `web-agent-manager` MCP가 빠진 공급자만 상단에 연결 알림이 나타난다. 버튼은 Codex의 `~/.codex/skills` 또는 Claude의 `~/.claude/skills`에 중앙 스킬을 연결하고, 공급자 공식 CLI의 `mcp add` 명령으로 production 브리지 진입점을 사용자 범위 stdio MCP로 등록한다. 공급자 설정 파일 내용이나 인증정보는 읽지 않는다.

스킬은 MCP 도구가 등록돼 있으면 이를 사용하고, 없으면 빌드된 로컬 브리지를 `npm run agent`로 호출하므로 브라우저 쿠키·CSRF·API 키를 다른 프로젝트에 복제하지 않는다.

```bash
npm run agent -- call context.get '{"chatId":160,"limit":80}'
npm run agent -- call delegation.send '{"sourceChatId":160,"targetChatId":163,"prompt":"#160의 남은 작업을 마무리하세요.","idempotencyKey":"160-to-163-finalize"}'
npm run agent -- call delegation.send_wait '{"sourceChatId":160,"provider":"claude","createNew":true,"prompt":"이 구현을 검토하고 결과를 반환하세요.","idempotencyKey":"160-claude-review","timeoutSeconds":300}'
npm run agent -- call delegation.wait '{"delegationId":1,"timeoutSeconds":300}'
```

작업 전달은 WAM이 켠 채팅 안에서만 된다. 부른 채팅은 `WEB_AGENT_MANAGER_CHAT_REF`로 확인하며, WAM 밖의 터미널에서는 조회만 할 수 있다.

stdio MCP 서버 진입점은 production build의 `dist/server/scripts/web-agent-manager-agent.js --mcp`다. 제공 도구는 프로젝트·채팅 목록, 세션 문맥 조회, 문맥 스냅샷, 비동기 작업 전달, 새 자식 채팅 생성과 완료 대기, 기존 전달 결과 대기·조회다. 실제 기록 파일이나 DB를 외부 에이전트가 직접 열지 않으며, 순환 위임 방지와 최대 깊이 제한을 적용한다. 새 자식 채팅을 만들 때는 `model`·`effort`로 모델과 추론 강도를 지정할 수 있으며, 지정할 수 있는 값은 `web_agent_manager_list_models`(CLI `models.list`)로 확인한다. 공급자 모델 목록에 없는 값은 거부하고, 기존 채팅에는 모델을 지정하지 않는다. 지정한 모델은 서버가 실행 중인 동안 그 채팅을 다시 시작해도 유지되며 서버 재시작 후에는 CLI 기본 모델로 돌아간다.

`web_agent_manager_ask_parent`·`web_agent_manager_answer_question`은 위임받은 자식과 부모 사이의 질문·답변에, `web_agent_manager_start_discussion`·`web_agent_manager_discussion_status`·`web_agent_manager_cancel_discussion`은 여러 에이전트의 토론에 쓴다. `web_agent_manager_start_orchestration`·`web_agent_manager_update_orchestration`·`web_agent_manager_orchestration_status`는 큰 작업을 나눠 맡기고 고치고 확인할 때 쓰며, 채팅에서 오케스트레이션을 켰을 때만 동작한다. `web_agent_manager_remember`·`web_agent_manager_list_memories`는 네 공급자가 함께 따르는 공용 기억에 규칙을 저장하고 조회하며, 수정과 삭제는 사용자가 화면에서 한다. 질문한 자식은 턴을 마치고, 답과 토론 결과는 해당 채팅에 새 메시지로 들어가므로 도구 호출을 붙잡고 기다릴 필요가 없다.

`web_agent_manager_browser_open`·`web_agent_manager_browser_read`·`web_agent_manager_browser_act`는 채팅 옆의 WAM 브라우저를 네 공급자가 똑같이 쓰는 도구다(#288, #289). 자세한 동작은 아래 [WAM 브라우저](#wam-브라우저)에 있다.

웹 채팅의 서브 에이전트 버튼은 같은 위임 계층을 사용한다. 새 작업마다 별도 대상 채팅을 만들며 기존 같은 공급자 채팅을 임의로 재사용하지 않고, 프로젝트 위임 기록과 대상 채팅의 실제 `busy/status`를 3초마다 함께 갱신한다. 자식 채팅에 pending 권한 요청이 생기면 최신 활성 위임의 source/target 연결로 부모 대화와 서브 에이전트 카드에 함께 표시하므로, 부모를 보고 있던 관리자가 대상 채팅을 따로 찾지 않고 결정할 수 있다. 대기 도구는 대상 사용자 프롬프트 뒤의 assistant 응답과 실제 idle 상태가 함께 확인돼야 완료 결과를 반환한다. 1,000자 초과 입력이 첨부 안내문으로 바뀌는 경우에도 원본 지시와 별도로 실제 터미널·history에 전달된 문구를 기록해 결과를 정확히 연결한다. 조회·생성·중단·종료·재시작과 승인 결정은 관리자 전용 API다.

## WAM 브라우저

채팅 머리의 지구본 단추를 누르면 채팅 옆에 브라우저가 열립니다. 휴대폰에서는 전체 화면으로 열립니다. 사용자가 여기서 직접 로그인하면 에이전트가 같은 화면에서 이어서 작업합니다. 에이전트가 만든 개발 화면은 `localhost:3000` 같은 주소로 봅니다.

- 브라우저는 채팅이 도는 컴퓨터에서 켜집니다. 연결된 컴퓨터의 채팅이면 그 컴퓨터의 `localhost`가 보입니다. 그 컴퓨터에 Chrome, Edge, Chromium, Brave 중 하나가 있어야 합니다. 다른 곳에 설치했다면 `WEB_AGENT_MANAGER_BROWSER_PATH`로 실행 파일을 지정합니다.
- 프로젝트마다 브라우저가 하나이고 로그인도 프로젝트별로 나뉩니다. 껐다 켜도 로그인은 남습니다. 메뉴의 `로그인과 기록 지우기`로 모두 지웁니다.
- 10분 동안 아무도 쓰지 않으면 꺼집니다. 동시에 켤 수 있는 수는 그 컴퓨터의 CPU와 메모리로 정합니다.
- 손바닥 단추를 누르면 다시 누를 때까지 에이전트가 브라우저를 쓰지 못합니다.
- 에이전트가 외부 사이트를 조작하거나, 로그인해 둔 사이트나 내부망 화면(`192.168.0.10`, `nas.local` 등)을 읽으려면 사용자가 사이트를 허용해야 합니다. 허용은 채팅마다 따로이고 브라우저를 끌 때까지 이어집니다. 결제, 삭제, 게시 같은 단추는 누를 때마다 묻습니다. `localhost`는 묻지 않습니다.
- 비밀번호나 인증번호를 입력하면 로그인한 사이트로 기억합니다. QR이나 패스키로 로그인했다면 알아볼 수 없으므로, 메뉴의 `로그인한 사이트로 표시`를 눌러 주세요. 그 사이트를 앞서 허용한 채팅에도 다시 묻습니다.
- 아직 안 되는 것: 파일 내려받기와 올리기, 화면의 글 복사, 소리. 배포하는 Docker 이미지에는 브라우저가 들어 있지 않습니다. 자동화된 브라우저의 로그인을 막는 사이트도 있습니다.

## 큰 작업 나눠 맡기기(오케스트레이션)

채팅의 상세 정보에서 `오케스트레이션`을 켜면, 에이전트가 큰 작업을 여러 개로 나눠 맡길 수 있습니다. 기본은 꺼짐이고, 꺼져 있으면 에이전트가 요청해도 서버가 거절합니다. 도중에 끄면 새 작업만 시작하지 않고 하던 작업은 끝까지 합니다.

- **나누기:** 채팅의 에이전트가 작업과 순서를 정합니다. 한 번에 20개까지 나눌 수 있습니다.
- **배정:** 작업마다 `설정 > 작업 자동 배정` 기준으로 컴퓨터, 계정, 모델을 고릅니다. 한 컴퓨터에서 동시에 하는 수는 CPU와 남은 메모리로 정합니다.
- **코드:** 작업마다 따로 만든 폴더와 `wam/<번호>/<작업>` 브랜치에서 일합니다. 끝나면 서버가 `wam/<번호>/main`에 모읍니다. 작업 중인 폴더와 현재 브랜치는 바꾸지 않습니다. 커밋하지 않은 변경은 나눈 작업에 들어가지 않습니다.
- **다른 컴퓨터:** 같은 저장소가 프로젝트로 등록돼 있어야 합니다. 필요한 커밋만 WAM 연결로 주고받으며 GitHub에는 올리지 않습니다.
- **충돌:** 먼저 끝난 작업과 충돌하면 그 작업을 맡은 에이전트가 정리합니다. 두 번 해도 안 되면 실패로 알리고 결과를 브랜치에 남깁니다.
- **멈췄을 때:** 터미널이 꺼지면 이어서 다시 맡기고(최대 3번), 계정 한도가 끝나면 다른 계정이나 컴퓨터로 옮깁니다. 연결이 끊긴 컴퓨터의 작업은 계속되고 있을 수 있어 다른 곳에 다시 맡기지 않습니다. 배포처럼 두 번 하면 안 되는 작업도 자동으로 다시 하지 않습니다.
- **보기:** 서브 에이전트 창의 `나눠 맡긴 작업`에서 진행 상황을 보고, 멈추고, 다시 하고, 질문에 답합니다. 모두 끝나면 채팅에 결과가 옵니다.

Git 저장소가 아닌 프로젝트는 이 컴퓨터에서 한 번에 하나씩 진행합니다. 작업 폴더는 끝난 지 3일이 지나면 지우고 브랜치는 남깁니다. 커밋하지 않은 파일이 있는 폴더는 지우지 않습니다.

## 실행 권한과 질문 구분

관리자의 **권한 요청 자동 승인** 설정은 WAM에 새로 도착한 실행 권한에만 적용한다. 훅과 구조화 요청은 요청 종류와 응답 형식을 확인한다. 터미널은 같은 메뉴가 900ms 뒤에도 보이는지 확인한 다음 키를 보내기 직전에 한 번 더 대조한다. 자동 결정은 승인 내역에 남기며, 이미 대기 중인 항목은 직접 결정한다.

### 2026-12-19에 대조한 설치본

| 공급자 | 확인한 코드 | 구별 기준 |
| --- | --- | --- |
| Codex 0.179.0 | [훅 요청 생성](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/core/src/tools/approvals.rs#L203), [터미널 승인 메뉴](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/tui/src/bottom_pane/approval_overlay.rs#L288), 설치본으로 생성한 app-server 타입 | 명령과 파일 변경 요청의 일회 허용 여부를 확인한다. 기존 터미널에 내용을 보내는 `writeStdin`은 수동으로 남긴다. 사용자 입력 및 MCP 추가 질문은 별도 메시지다. WAM이 지원하지 않는 구조화 질문은 기존처럼 지원 오류로 반환한다. CLI가 자체적으로 요구하는 추가 검토는 계속 적용된다. |
| Claude Code 2.1.353 | CLI 배포본의 `sdk-tools.d.ts`, [Agent SDK 0.3.353](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk/v/0.3.353)의 `core.mjs` 및 타입 선언 | 실행 권한, 사용자 대화, 추가 질문의 처리 경로가 구분된다. WAM은 실제로 받는 PermissionRequest 훅에서 호출 이름과 입력도 확인한다. 질문, 계획 검토, 설치 제안을 승인하지 않는다. |
| Grok 1.0.92 | Linux x86-64 설치본에서 편집·일반 권한 제목을 만드는 분기와 세션 및 지속 허용 선택지를 조립하는 코드 참조를 확인했다. | 허용 요청 문구, 승인 전용 단축키 안내, 거부 항목과 단독 Yes가 함께 있는 메뉴에서 단독 Yes의 실제 번호만 보낸다. |
| Antigravity 1.6.1 | Linux x86-64 설치본의 Go 함수 표와 기계어에서 `ToolConfirmationModel.View → choices`, `handleConfirm → choices` 및 `AskQuestionModel.handleEnter → advanceOrSubmit` 경로를 대조했다. | 명령 실행, 파일 수정·접근·생성, 도구 호출의 제목과 일회 허용 문구가 맞는지 확인한다. 관리자 권한 상승과 대화 전체·영구 허용, 모드 변경, 질문은 이 경로에서 선택하지 않는다. |

Codex는 설치 버전에 해당하는 원본 소스를 확인했다. Claude는 패키지에 포함된 타입과 SDK 처리 코드를, Grok과 Antigravity는 컴파일된 실행 파일을 분석했다. 터미널 문구와 화면 배치는 버전에 따라 달라질 수 있다. 일회성 허용을 확인할 수 없으면 자동으로 입력하지 않는다.
