# 4개 AI 공급자(Windows 배포판 기준) 세부 기능 총망라 & WAM 대비 갭 마스터 카탈로그

- 기준 일시: 2026-12-20
- 실측 대상:
  - **Claude Code** `2.1.353` (`claude.exe` + CLI 실물)
  - **Codex** `0.179.0` (`codex.exe` + `app-server` 260개 RPC + `features list`)
  - **Antigravity (`agy`)** `1.6.1` (`agy.exe` + 내장 21개 스킬 + 서브커맨드/프로토콜)
  - **Grok CLI** `1.0.92` (`grok` CLI 실물)
- 대조 대상: **WAM (`web-agent-manager`)** `main` (2026-12-20 기준)
- 상태 표기:
  - `✅ 있음`: WAM 웹 UI / API / 자동화로 직접 지원
  - `🟡 부분`: 일부 공급자만 지원하거나, 명령 텍스트 입력/프로필 설정 등 우회만 가능
  - `❌ 없음`: 공급자 배포판엔 있으나 WAM에 미구현

---

## A. 멀티에이전트 · 네이티브 서브에이전트 · 팀 · 스웜 (8개)

| # | 세부 기능 | Claude (`2.1.353`) | Codex (`0.179.0`) | Antigravity (`1.6.1`) | Grok (`1.0.92`) | WAM 현재 |
| --- | --- | --- | --- | --- | --- | --- |
| A1 | **공급자 자체 서브에이전트 자동 실행 기록 열람** | `Agent` 서브에이전트 (`subagents/agent-*.jsonl`) | 내장 `spawn_agent` 자식 스레드 | `invoke_subagent` / `define_subagent` (개별 `brain/<convId>`) | 내장 서브에이전트 (`--agents`) | ❌ **없음** (`history-sync.ts:29`가 Claude `subagents/` 스킵. WAM 위임만 표시) |
| A2 | **활성 서브에이전트 전환·직접 메시지 개입** | `/agents` 목록·설정 | `/agent`, `/subagents` 스레드 전환 | `send_message`, `manage_subagents` (목록·종료) | — | ❌ **없음** |
| A3 | **백그라운드 에이전트 분리·재접속·로그·재기동** | `--bg`, `/background`, `attach`, `logs`, `stop`, `respawn`, `rm` | `codex agents` 백그라운드 세션 | 서브에이전트 비동기 실행·리액티브 웨이크업 | `grok leader` | ❌ **없음** |
| A4 | **에이전트 팀 / 스웜 공유 메시지 보드** | `Teammate` / Agent Teams | `agent_message_board` (개발중) | `/swarm`, `/teamwork`, `swarm_pane`(개요/타임라인), `swarm_monitor`(정체 감시), `swarm_narrator`, 워커별 모델 동적 전환·워크스페이스 share/branch | — | ❌ **없음** |
| A5 | **코드 기반 멀티에이전트 파이프라인/병렬 배치** | `/workflows`, `/batch` (대규모 독립 병렬 분할) | `multi_agent_v2` | `run_workflow` (Python `parallel`/`pipeline`/`phase` 오케스트레이션) | — | ❌ **없음** |
| A6 | **전체 대화 중 "내 응답 대기" 통합 커맨드 센터** | `claude agents` | `codex agents` | `agy agentview --needs-you` | `grok dashboard` (부모+서브에이전트 통합) | 🟡 **부분** (WAM 승인 알림 배지는 있으나 공급자 네이티브 대기함/서브에이전트 대기 미통합) |
| A7 | **보조 모델 어드바이저(Advisor)** | `/advisor` (작업 중 보조 모델 자문) | — | — | — | ❌ **없음** |
| A8 | **교차 공급자 위임 (Claude↔Codex↔Grok)** | — | — | — | — | ✅ **WAM 강점** (`web-agent-manager-delegate` + `SubagentManager`) |

---

## B. 대화 분기 · 되감기 · 체크포인트 · 세션 생명주기 (10개)

| # | 세부 기능 | Claude (`2.1.353`) | Codex (`0.179.0`) | Antigravity (`1.6.1`) | Grok (`1.0.92`) | WAM 현재 |
| --- | --- | --- | --- | --- | --- | --- |
| B1 | **대화 중간/현재 시점에서 새 채팅으로 분기(Fork)** | `/branch`, `--fork-session` | `thread/fork`, `/fork`, `codex fork` (특정 턴 분기) | `/fork`, `swarm add(fork:...)` | `--fork-session` | ❌ **없음** |
| B2 | **현재 대화를 상속한 포크 백그라운드 서브에이전트** | `/fork` | — | `swarm add(fork:"coordinator")` | — | ❌ **없음** |
| B3 | **본 대화 오염 없는 임시 사이드 질문** | `/btw` | `/btw`, `/side` | — | — | ❌ **없음** |
| B4 | **턴 단위 되감기 — 대화+코드 동시/선택 복구** | `/rewind` + `file-history` (대화만/코드만/둘 다) | `thread/revert` (턴 롤백) | `/rewind` + checkpoint | `/rewind`, `--restore-code` (`rewind_points.jsonl`, `hunk_records.jsonl`) | ❌ **없음** |
| B5 | **대화 아카이브·복구** | — | `thread/archive`, `unarchive`, `/archive` | `conversations` HTTP API (`archive`) | — | ❌ **없음** |
| B6 | **대화 핀·별표·태그·그룹 정리** | — | `thread/section/move` | `conversations` HTTP API (`pin`/`star`/`tag`/`group`) | — | ❌ **없음** |
| B7 | **세션 삭제 시 자식/서브에이전트 연쇄 삭제** | — | `/delete` (transcript + descendant) | `manage_subagents kill` (자손 + 공유 워크스페이스 삭제) | `grok sessions delete` | ❌ **없음** |
| B8 | **세션 한 줄 요약 / 포커스 뷰** | `/recap`, `/focus` (마지막 프롬프트·요약 중심) | — | — | — | ❌ **없음** |
| B9 | **세션 내용 전문 검색 · 타임라인 · 마크다운 내보내기** | `/export` | `thread/search`, `thread/timeline/list` | `conversations list` | `grok sessions search`, `grok export` | ❌ **없음** |
| B10 | **세션 이름 변경 & 자동 제목 / 채팅 백업·복원** | `/rename`, `aiTitle` | `/rename`, `thread/name/set` | `/rename`, `conversations` rename | 세션 제목 | 🟡 **부분** (Claude·Codex 이름변경 ✅, **Antigravity·Grok 이름변경 ❌**, WAM 채팅 스냅샷 백업/복원 ✅) |

---

## C. 작업 중 실시간 제어 · 조향 · 대기열 · 목표 (7개)

| # | 세부 기능 | Claude (`2.1.353`) | Codex (`0.179.0`) | Antigravity (`1.6.1`) | Grok (`1.0.92`) | WAM 현재 |
| --- | --- | --- | --- | --- | --- | --- |
| C1 | **진행 중인 턴 중단 없이 방향 수정(Steer)** | — (인터럽트 후 재지시) | `turn/steer` | — | — | ❌ **없음** |
| C2 | **작업 중 추가 지시 대기열(Queue) 조회·편집·취소** | 작업 중 입력 큐 적재 | `thread/queue/add`·`changed`·`start`, `codex queue` | `user-queued` 자동 대기열 | 작업 중 입력 대기열 | 🟡 **부분** (전송만 가능, 대기열 목록 조회·수정·취소 UI 없음) |
| C3 | **다음 프롬프트 자동 예측 추천** | `--prompt-suggestions` | `thread/prediction/request`·`updated` | — | — | ❌ **없음** |
| C4 | **세션 목표(Goal) 설정·추적·자율 장기 실행** | `/goal` | `thread/goal/set`·`get`·`clear`·`updated`, `goals` | `/goal` (오버나이트 자율 완료) | — | ❌ **없음** |
| C5 | **`@` 멘션 자동완성 (파일·폴더·스킬·앱·에이전트)** | `@파일/폴더` | `/mention`, `mentions_v2`, `fuzzyFileSearch` | `@파일` | `@` | 🟡 **부분** (파일·폴더 `@` 및 채팅 `#` 자동완성 ✅, 스킬·앱·에이전트 `@` 멘션 ❌) |
| C6 | **작업 디렉터리 동적 변경 & 추가 폴더 접근 허용** | `/cd`, `/add-dir` | `--add-dir`, `/sandbox-add-read-dir` | `--add-dir` | `--add-dir` | 🟡 **부분** (프로필 `additionalWritePaths`만 지원, 실행 중 `/cd`·동적 폴더 추가 UI 없음) |
| C7 | **실행 중단(Interrupt) & 실시간 작업 상태 표시** | `Ctrl+C` / `Stop` 훅 | `turn/interrupt` | 취소/중단 | 중단 | ✅ **있음** |

---

## D. 인터랙티브 카드 · 계획 · 아티팩트 · 실시간 Diff/스트리밍 (11개)

| # | 세부 기능 | Claude (`2.1.353`) | Codex (`0.179.0`) | Antigravity (`1.6.1`) | Grok (`1.0.92`) | WAM 현재 |
| --- | --- | --- | --- | --- | --- | --- |
| D1 | **객관식·복수선택 질문 카드** | `AskUserQuestion` | `request_user_input` | `ask_question` | — | 🟡 **부분** (**Claude만 카드 지원**, Codex·Antigravity ❌) |
| D2 | **계획(Plan) 본문 인라인 검토·승인·수정 요청** | `ExitPlanMode`, `/ultraplan` (브라우저 검토) | `turn/plan/updated`, `thread/prepareApprovedPlan` | `ArtifactMetadata` (`RequestFeedback`) | Plan 모드 | 🟡 **부분** (**Claude `ExitPlanMode`만 카드 지원**, Ultraplan·Codex·Antigravity ❌) |
| D3 | **실시간 작업 단계 체크리스트 패널** | — (Task/Todo 도구) | `turn/plan/updated` | `update_steps` (라이브 체크리스트) | — | ❌ **없음** |
| D4 | **아티팩트 인라인 뷰어 (Markdown·Mermaid·캐러셀·문서 산출물)** | — | `artifact` (개발중) | `ArtifactMetadata`, `document_deliverables` (PDF/DOCX/PPTX/XLSX) | — | ❌ **없음** (일반 파일 다운로드 링크만 지원) |
| D5 | **Generative UI / MCP Apps (채팅 내 인터랙티브 HTML 위젯)** | — | `enable_mcp_apps` (개발중) | `generative_ui`, `mcp-app-development` | — | ❌ **없음** |
| D6 | **특정 턴 변경 파일 인라인 Diff & 실시간 패치 스트림** | `/diff` (턴별 diff 뷰어) | `turn/diff/updated`, `item/fileChange/patchUpdated` | Diff/파일 수정 내역 | `hunk_records.jsonl` | ❌ **없음** (Git 탭 전체 diff만 존재, 턴별 diff 접기/펼치기 없음) |
| D7 | **실시간 추론(Thinking/Reasoning) 요약 스트리밍** | `thinking` 블록 | `item/reasoning/summaryTextDelta`, `concurrent_reasoning_summaries` | `thinking` 블록 | `--include-partial-messages` | 🟡 **부분** (완료 후 JSONL 기록 표시 위주, 실시간 요약 스트림 없음) |
| D8 | **도구 호출 진행률 · 명령 실시간 stdout/stdin 스트림 · 전용 도구 뷰** | `tool-calls` 전용 패널 | `item/commandExecution/outputDelta`, `terminalInteraction`, `item/mcpToolCall/progress` | 도구 실행 로그 | 스트리밍 이벤트 | ❌ **없음** (터미널 탭으로 직접 전환해야 실시간 출력 확인 가능) |
| D9 | **MCP 인증/입력 Elicitation 팝업** | `Elicitation` 훅 | `auth_elicitation`, `tool_call_mcp_elicitation` | — | — | ❌ **없음** |
| D10 | **구조화 프로토콜 직접 통신 (PTY 스크래핑 탈피)** | `--input/output-format stream-json` | `codex app-server` (260 RPC) | `agy acp` (Agent Client Protocol), `stream-json` | `--output-format streaming-messages-json`, `grok agent stdio/serve` | 🟡 **부분** (Codex `app-server` 일부 RPC만 실험 연동, 나머지 3종은 PTY+JSONL 폴링) |
| D11 | **이미지 첨부·세션 산출물 썸네일·모바일 핀치 줌 뷰어** | 이미지·`scratchpad` | `-i`/`--image`, `view_image` | 이미지·`brain` | 이미지 | ✅ **있음** (`ImageLightbox` + `session-artifacts`) |

---

## E. 컨텍스트 관리 · 장기 메모리 · 학습 (7개)

| # | 세부 기능 | Claude (`2.1.353`) | Codex (`0.179.0`) | Antigravity (`1.6.1`) | Grok (`1.0.92`) | WAM 현재 |
| --- | --- | --- | --- | --- | --- | --- |
| E1 | **현재 채팅 컨텍스트 창 점유율 게이지 & 항목별 시각화** | `/context` | `thread/tokenUsage/updated` | 컨텍스트 사용량 | 컨텍스트 추적 | ❌ **없음** (누적 과금 토큰 통계만 존재) |
| E2 | **원클릭 대화 압축(요약 지시어 지정) & 자동 압축 기준 설정** | `/compact`, `--autocompact` | `thread/compact/start`, `/compact` | `/compact`, `conversations compact` | `/compact` | ❌ **없음** (채팅에 `/compact` 직접 타이핑만 가능) |
| E3 | **에이전트 자동 메모리(Auto-Memory) 조회·편집·초기화** | `auto_memory`, `/memory` (`memory/`) | `memory/rollout`·`reset`, `thread/memoryMode/set`, `/memories` | `memory` 내장 스킬 | `/memory`, `/flush`, `grok memory clear` | ❌ **없음** |
| E4 | **백그라운드 메모리 자동 정리·통합 (Dream)** | `dream` | `memory/rollout` | — | `--memory-flush` | ❌ **없음** |
| E5 | **교정 내용 영구 규칙·스킬 자동 학습** | — | — | `/learn` | — | ❌ **없음** |
| E6 | **시스템 프롬프트 스냅샷 고정 / 추가 규칙·프롬프트 주입** | `--system-prompt-snapshot`, `--append-system-prompt` | `config` developer instructions | `--settings` | `--rules`, `--system-prompt-file` | ❌ **없음** |
| E7 | **전역/프로젝트 지침 파일 편집 & 통일** | `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md` | `AGENTS.md`, `AGENTS.override.md` | `rules`, `GEMINI.md`, `AGENTS.md` | 프로젝트 지침 | 🟡 **부분** (Claude·Codex 지침 편집/통일 ✅, **Antigravity 규칙·Grok 지침 ❌**) |

---

## F. 권한 · 보안 · 지능형 자동승인 · 샌드박스 (8개)

| # | 세부 기능 | Claude (`2.1.353`) | Codex (`0.179.0`) | Antigravity (`1.6.1`) | Grok (`1.0.92`) | WAM 현재 |
| --- | --- | --- | --- | --- | --- | --- |
| F1 | **권한 모드 표시 및 런타임 전환** | `default`/`acceptEdits`/`plan`/`auto`/`dontAsk`/`bypassPermissions` | `collaborationMode` (`/plan`) | `accept-edits`/`auto`/`plan` | `default`/`acceptEdits`/`auto`/`dontAsk`/`bypassPermissions`/`plan` | 🟡 **부분** (Claude·Antigravity·Grok ✅, **Codex 런타임 모드 전환 ❌**) |
| F2 | **AI 지능형 자동승인 리뷰어 & 거부 사유 오버라이드** | `auto-mode config/critique`, `fewer-permission-prompts` | **Guardian** (`--approve-for-me`, `item/autoApprovalReview/*`, `/approve`, `thread/approveGuardianDeniedAction`) | — | — | ❌ **없음** |
| F3 | **도구별 세부 allow/ask/deny 규칙 런타임 편집** | `/permissions`, `--allowedTools`, `--disallowedTools` | `config.toml` 정책 | `permissions` | `--allow`, `--deny`, `--disallowed-tools` | 🟡 **부분** (프로젝트 프로필 사전 설정만 지원, 채팅 중 규칙 편집/조회 UI 없음) |
| F4 | **샌드박스 모드 전환 & Windows 네이티브 샌드박스 마법사** | `/sandbox`, `--restricted` | `--sandbox`, `/setup-default-sandbox`, `windowsSandbox` (elevated/unelevated), `sandbox uninstall` | `--sandbox` | `--sandbox` | 🟡 **부분** (프로필 사전 지정만, Windows 샌드박스 설정·상태·해제 UI 없음) |
| F5 | **커스텀 설정 일괄 차단 안전/베어 모드** | `--safe-mode`, `--bare` | `--strict-config` | — | — | 🟡 **부분** (내부 모니터 실행용만, 사용자 트러블슈팅 토글 없음) |
| F6 | **표준입력(stdin) 쓰기 승인 & 이동된 실행파일 허용** | `claude accept-program` | `write_stdin_approval` | — | — | ❌ **없음** |
| F7 | **훅 신뢰(Trust) 관리 UI** | `settings` hooks | `/hooks` trust/disable | hooks | `/hooks-trust`, `/hooks-add` | ❌ **없음** |
| F8 | **버전 관리형 프로젝트 실행 프로필(Profile)** | — | `-p`/`--profile` | `--profile` | — | ✅ **WAM 강점** (버전 관리·활성화·준비상태 점검 지원) |

---

## G. 세션 내부 백그라운드 작업 · 루프 · 스케줄러 · 자동화 (5개)

| # | 세부 기능 | Claude (`2.1.353`) | Codex (`0.179.0`) | Antigravity (`1.6.1`) | Grok (`1.0.92`) | WAM 현재 |
| --- | --- | --- | --- | --- | --- | --- |
| G1 | **세션 내부 백그라운드 셸/데몬 목록·로그·입력·종료** | `/tasks`, `/bashes`, `/stop` | `/ps`, `/stop`, `thread/backgroundTerminals/clean`, `thread/shellCommand` | `manage_task` (list/status/send_input/kill) | `grok leader list/info/kill` | ❌ **없음** |
| G2 | **세션 내부 원샷 타이머 · 크론 · 데몬 자동화** | `/schedule` (routines) | `in_app_local_automation`, `sleep_tool` | `schedule` (`DurationSeconds`/`CronExpression`/`IsDaemon`), `automation` 스킬 | — | ❌ **없음** (WAM 외부 프롬프트 예약과 별개) |
| G3 | **프롬프트 반복 실행 루프(Proactive Loop)** | `/loop` (`/proactive`) | — | — | — | ❌ **없음** |
| G4 | **PR CI 실패·리뷰 댓글 자동 수정 웹 세션** | `/autofix-pr` | — | — | — | ❌ **없음** |
| G5 | **외부 예약 프롬프트 실행(Cron → 채팅 전송)** | — | — | — | — | ✅ **WAM 강점** (`SchedulesView` + `prompt-schedule-routes`) |

---

## H. 코드 리뷰 · 검증 · 개발 워크플로 내장 기능 (6개)

| # | 세부 기능 | Claude (`2.1.353`) | Codex (`0.179.0`) | Antigravity (`1.6.1`) | Grok (`1.0.92`) | WAM 현재 |
| --- | --- | --- | --- | --- | --- | --- |
| H1 | **네이티브 원클릭 코드 리뷰 & 클라우드 딥 멀티에이전트 리뷰** | `/review`, `/ultrareview` (`bugs.json`), `code-review`, `security-review` | `review/start`, `codex review`, `/review` | `/boost`, `/grill-me` | — | ❌ **없음** |
| H2 | **앱 실행 기반 변경 자동 검증·단순화·디버그 워크플로** | 번들 스킬 `/run`, `/verify`, `/simplify`, `/debug`, `/run-skill-generator` | — | — | — | 🟡 **부분** (도구 탭에 명령어 템플릿만 노출, 전용 결과 카드 없음) |
| H3 | **병렬 딥 리서치 & 데이터 시각화** | `deep-research`, `dataviz` | — | `search_web` | — | 🟡 **부분** (명령 입력만) |
| H4 | **관리형 Git Worktree & 지연 클론(Lazy Clone)** | `-w`/`--worktree` | `--worktree` | `--worktree` | `-w`, `grok worktree`, `grok clone` (grove FUSE/NFS) | ✅ **있음** (WAM 자체 워크트리 채팅 생성/연결 ✅, 단 지연 클론 ❌) |
| H5 | **프로젝트 지침 자동 초기화 & 팀 온보딩 가이드** | `/init`, `/team-onboarding` | `/init` | — | — | 🟡 **부분** (명령 입력만) |
| H6 | **공식 GitHub/Slack 앱 OAuth 설치** | `/install-github-app`, `/install-slack-app`, `/web-setup` | — | `permissioned-github` | — | 🟡 **부분** (WAM 자체 `gh` CLI + Slack/ntfy 알림 연동 별도 보유) |

---

## I. 확장 생태계: MCP · 스킬 · 플러그인 · 마켓플레이스 · 훅 · 앱 커넥터 (9개)

| # | 세부 기능 | Claude (`2.1.353`) | Codex (`0.179.0`) | Antigravity (`1.6.1`) | Grok (`1.0.92`) | WAM 현재 |
| --- | --- | --- | --- | --- | --- | --- |
| I1 | **MCP 서버 목록·추가·수정·토글·삭제** | `.mcp.json`, `claude mcp` | `config.toml`, `codex mcp` | `agy mcp add/remove/list/enable/disable` | `config.toml`, `grok mcp` | 🟡 **부분** (Claude·Codex·Grok ✅, **Antigravity ❌**) |
| I2 | **MCP OAuth 로그인/로그아웃/토큰 갱신 & Desktop에서 가져오기** | `claude mcp add-from-claude-desktop` | `codex mcp login/logout`, `mcpServer/oauth`, `mcp_oauth_refresh_coordination` | MCP OAuth | `grok mcp doctor` | ❌ **없음** |
| I3 | **스킬 목록 스캔·필터·정렬·토글·리로드** | `/skills`, `/reload-skills`, `.claude/skills` | `skills/list`, `skills/config/write`, `/skills` | `.agents/skills`, `builtin/skills` (21종) | `/skills` | 🟡 **부분** (Claude 스캔만 ✅, 필터/토글/리로드 ❌, **Codex·Antigravity·Grok 스킬 스캔 ❌**) |
| I4 | **스킬의 MCP 의존성 자동 설치** | — | `skill_mcp_dependency_install` | — | — | ❌ **없음** |
| I5 | **플러그인 & 마켓플레이스 검색·설치·제거·설정·공유·리로드** | `claude plugin` (install/configure/enable/disable), `/reload-plugins` | `plugin/search`·`install`·`uninstall`·`share`, `remote_plugin`, `recommended_plugins` | `agy plugin` (list/install/uninstall/enable/disable/import) | `grok plugin` (git/로컬 설치·업데이트), `/plugins` | ❌ **없음** (WAM 마켓플레이스는 정적 안내 수준, 실제 CRUD 불가) |
| I6 | **Apps / 외부 서비스 커넥터 탐색 & 멘션** | — | `/apps`, `apps` | — | — | ❌ **없음** |
| I7 | **사용자 커스텀 라이프사이클 훅 조회·추가·편집** | `PreToolUse`, `PostToolUse`, `SubagentStart/Stop`, `PreCompact`, `TaskCompleted`, `ConfigChange` 등 | `/hooks` | `hooks` | `/hooks-list`, `/hooks-add`, `/hooks-trust` | ❌ **없음** (WAM은 내부 브리지용 5개 훅만 자동 주입) |
| I8 | **타 AI 에이전트 설정·메모리·플러그인·대화 가져오기** | `claude import [codex/gemini/cursor]` | `externalAgentConfig/detect`·`import`, `external_agent_memory_import`, `/import` | `agy plugin import [gemini/claude]`, `migrate-agent-settings`, `migrate-workflows` | — | ❌ **없음** |
| I9 | **도구 탭 슬래시 명령 카탈로그** | 83개 내장 + `.claude/commands` | 52개 내장 + `.codex/prompts` | `/plan`, `/boost`, `/swarm`, `/teamwork`, `/grill-me`, `/goal`, `/schedule`, `/browser`, `/compact`, `/learn`, `/artifact` 등 | 16개 내장 | 🟡 **부분** (Claude·Codex·Grok ✅, **Antigravity 0개 ❌**) |

---

## J. 멀티모달 · 브라우저 · 컴퓨터 제어 · 음성 · 이미지 생성 (6개)

| # | 세부 기능 | Claude (`2.1.353`) | Codex (`0.179.0`) | Antigravity (`1.6.1`) | Grok (`1.0.92`) | WAM 현재 |
| --- | --- | --- | --- | --- | --- | --- |
| J1 | **내장 브라우저 자동화 & 주석/CDP 제어** | `--chrome` (Claude in Chrome) | `browser_use`, `browser_use_full_cdp_access`, `browser_annotation_api`, `in_app_browser` | `/browser` (웹 탐색·조작) | — | ❌ **없음** |
| J2 | **데스크톱 화면·마우스·키보드 조작 (Computer Use)** | `computer-use` | `computer_use` | — | — | ❌ **없음** |
| J3 | **실시간 음성 대화 · 받아쓰기(Dictation) · 원격 마이크** | `/voice` | `thread/realtime/*`, `in_app_voice`, `in_app_dictation` | `/voice`, `agy mic-serve` (원격 호스트 마이크 포워딩) | — | ❌ **없음** |
| J4 | **네이티브 이미지 생성·편집** | — | `image_generation`, `image_generation_animation` | `image-generator` (Nano Banana) | — | ❌ **없음** |
| J5 | **React 디자인 시스템 동기화** | `design-sync` (Claude Design) | — | — | — | ❌ **없음** |
| J6 | **오디오·비디오·PDF·오피스 문서 인라인 미리보기** | 파일 읽기 | `view_image` | `read_file` (PDF/DOCX/PPTX/XLSX/오디오/비디오/이미지) | 파일 읽기 | 🟡 **부분** (파일 탭에서 이미지·텍스트·코드·HTML·PDF·오디오·비디오 인라인 미리보기 ✅, DOCX/PPTX/XLSX 오피스 문서 인라인 뷰어 ❌) |

---

## K. 클라우드 · 원격 제어 · 데스크톱 핸드오프 · 다중 컴퓨터 (7개)

| # | 세부 기능 | Claude (`2.1.353`) | Codex (`0.179.0`) | Antigravity (`1.6.1`) | Grok (`1.0.92`) | WAM 현재 |
| --- | --- | --- | --- | --- | --- | --- |
| K1 | **로컬 ↔ 웹/클라우드/데스크톱 앱 세션 이동·핸드오프** | `/desktop`, `/teleport`, `--cloud`, `/remote-env` | `/app` (ChatGPT 앱 계속), `--cloud`, `--env` | `--remote-agent`, `--project`, `--new-project` | `grok worker` (Cursor private worker) | ❌ **없음** |
| K2 | **원격 제어 데몬 & 1회용 페어링 코드/QR · 내장 웹 허브** | `--remote-control`, `/mobile` (QR) | `codex remote-control pair`, `--remote ws://` | `agy remote-control pair`, `agy --hub` (로컬 Web UI) | `grok agent headless/serve` | ❌ **없음** (WAM 자체가 웹/모바일 제어판 역할) |
| K3 | **공유 로컬 백그라운드 데몬 유지** | — | `app-server daemon`, `daemon_auto_start` | `agy server` (공유 CLI 서버) | `grok leader` | ❌ **없음** |
| K4 | **IDE 열린 파일·선택 영역 컨텍스트 연동** | `/ide` | `/ide` | IDE 확장 연동 | — | ❌ **없음** |
| K5 | **로컬 오픈소스 모델(Ollama/LM Studio) 연결** | — | `--oss --local-provider lmstudio/ollama` | — | — | ❌ **없음** |
| K6 | **엔터프라이즈 클라우드 공급자 마법사 (Bedrock/Vertex/GCP/Gateway)** | `/setup-bedrock`, `/setup-vertex`, `claude gateway` | `bedrock_setup_wizard`, `gcp_setup_wizard`, `gateway_setup_wizard` | Google Workspace / Vertex | — | ❌ **없음** |
| K7 | **다중 컴퓨터(Federation) 통합 프로젝트 관리 UX** | — | `--remote` | `--remote-agent` | `grok worker` | 🟡 **부분** (WAM에 연결 기능은 있으나 별도 축소 창으로 분리돼 로컬 프로젝트처럼 통합 관리 불가) |

---

## L. 모델 실행 옵션 · 속도 · 스타일 · 사용량 · 계정 · 과금 (9개)

| # | 세부 기능 | Claude (`2.1.353`) | Codex (`0.179.0`) | Antigravity (`1.6.1`) | Grok (`1.0.92`) | WAM 현재 |
| --- | --- | --- | --- | --- | --- | --- |
| L1 | **Fast / Ultrafast 모드(Service Tier) 토글** | `/fast` (`fast_mode`) | `/fast`, `fast_mode`, `ultrafast_mode`, `service_tier` | `/fast` | — | ❌ **없음** |
| L2 | **응답 성격·스타일 선택(Personality)** | output styles | `/personality` (`friendly`/`pragmatic`/`none`) | — | — | ❌ **없음** |
| L3 | **실시간 웹 검색 토글** | WebSearch | `--search` (`web_search`) | `search_web` | `--disable-web-search` | ❌ **없음** |
| L4 | **추론 강도(`effort`) & 스텝별 모델 전환** | `/effort` (`low`~`max`/`auto`) | `reasoning_effort`, `step_model_switching` | `--effort` (`none`~`max`) | `--reasoning-effort` | 🟡 **부분** (4개 공급자 추론 강도 ✅, `step_model_switching` ❌) |
| L5 | **사용량·한도·초기화권 조회·수동소모·자동소모** | 5시간/주간 + 초기화권 | 5시간/주간 + 초기화권 | 쿼터 + **AI Credits / PAYG** | `/usage show` | 🟡 **부분** (Claude·Codex 초기화권 ✅, **Antigravity AI Credits/PAYG 미표시**) |
| L6 | **초과 사용량 크레딧·비용 상세·게스트 패스·패턴 리포트** | `/usage-credits`, `overage`, `/passes`, `/insights`, `/cost` | `account/sendAddCreditsNudgeEmail` | PAYG 과금 상세 | `grok usage <session> <turn>` | ❌ **없음** |
| L7 | **다중 계정 슬롯 & 다른 계정 세션 이어가기** | `CLAUDE_CONFIG_DIR`, `--allow-account-switch` | `CODEX_HOME`, `chatgpt_account_switching` | 계정 전환 | 계정 슬롯 | 🟡 **부분** (Claude·Codex·Grok ✅, **Antigravity ❌**, 계정 교차 재개 ❌) |
| L8 | **인증 저장소·장기 토큰·원격 동기화** | `windows-credman`/`.sealed`, `setup-token` | `auth.json`, `secret_auth_storage` | `agy login` | `--oauth` | 🟡 **부분** (Codex 원격 동기화 ✅, Claude Windows credman 읽기 ✅, 장기 토큰·타 공급자 동기화 ❌) |
| L9 | **Android 홈 위젯 사용량·초기화 카운트다운** | — | — | — | — | ✅ **WAM 강점** (공급자 활성화 연동, 주간 95% 자동 전환) |

---

## M. 개인화 · 진단 · 유지보수 · Windows 특화 (5개)

| # | 세부 기능 | Claude (`2.1.353`) | Codex (`0.179.0`) | Antigravity (`1.6.1`) | Grok (`1.0.92`) | WAM 현재 |
| --- | --- | --- | --- | --- | --- | --- |
| M1 | **설치·인증·설정·권한 종합 자가 진단** | `claude doctor`, `doctor` 스킬 | `codex doctor`, `/debug-config` | — | `grok doctor`, `grok inspect --json` | ❌ **없음** |
| M2 | **프로젝트 데이터 정리 · 디스크 사용량 · 롤아웃 마이그레이션** | `claude purge` (`--dry-run`) | `migrate-rollouts`, `migrate-nfs-db` | `agy conversations list/clean` | `grok du` | ❌ **없음** |
| M3 | **세션 트레이스 내보내기 & 힙덤프 진단** | `/heapdump` | `feedback` 로그 | — | `grok trace` | ❌ **없음** |
| M4 | **UI 개인화 (Vim 입력·키바인딩·테마·상태줄·색상·펫)** | `/theme`, `/color`, `/keybindings`, `/statusline`, `/scroll-speed` | `/vim`, `/keymap`, `/theme`, `/statusline`, `/title`, `/pets` | `theme` | `/multiline` | ❌ **없음** |
| M5 | **Windows 특화 기능 연동** | PowerShell 도구, `windows-credman`/DPAPI `.sealed` | `windowsSandbox`(elevated/unelevated), `powershell_shell_version` | 데스크톱 앱(`.gemini/antigravity`) vs CLI(`.gemini/antigravity-cli`) 이중 경로 | Windows CLI | 🟡 **부분** (경로·인증 읽기·데스크톱 기록 스캔 ✅, Windows 샌드박스 설정 UI·데스크톱 페어링 ❌) |

---

## 요약 통계 (총 98개 세부 기능)

- **WAM 완전 지원(`✅`)**: **7개** (작업 중단/상태, 이미지/산출물 라이트박스, Git Worktree 채팅, WAM 자체 교차 위임, 프로젝트 실행 프로필, 외부 프롬프트 예약, Android 위젯)
- **WAM 부분 지원(`🟡`)**: **28개** (일부 공급자·항목만 지원하거나, 명령 텍스트 입력·사전 프로필로만 우회 가능)
- **WAM 미지원(`❌`)**: **63개** (공급자 네이티브 서브에이전트/스웜, 대화 분기/되감기/사이드 질문, Steer/대기열 편집, Codex·Antigravity 질문·계획·체크리스트·아티팩트·턴별 Diff, 컨텍스트 게이지/자동 메모리/압축, Guardian 자동승인, 세션 내부 백그라운드/크론/루프, 플러그인/마켓플레이스/훅 CRUD, Antigravity 도구 탭·다중 계정·MCP·ACP, 브라우저/음성/Computer Use/이미지 생성, 클라우드/텔레포트/IDE 연동 등)
