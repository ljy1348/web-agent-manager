# 개발 구조와 검증

## 개발 구조

Linux·macOS와 Windows WSL2에서 Codex CLI와 Claude Code의 실제 인터랙티브 TUI를 한 웹 화면으로 관리하는 애플리케이션이다. 각 채팅은 독립 tmux 세션과 PTY를 사용하며, 대화 내용은 터미널 문자열이나 DB 미러링이 아니라 공급자 전역 JSONL 기록을 매 요청 직접 읽어(mtime 캐시 적용) 커서 페이지네이션으로 표시한다. DB에는 앱 자체 메타데이터(상태·프로젝트·tmux·approval)와 삭제 후에도 유지할 숫자형 토큰 사용 이벤트만 저장하며 메시지 본문은 복제하지 않는다.

프론트엔드는 `src/client/main.tsx`가 최상위 상태와 실시간 연결을 조정하고, 화면 단위 구현은 `src/client/features/*` 아래에 둔다. 공통 API 호출은 `src/client/api.ts`, 표시·승인·포맷 유틸은 `src/client/lib/*`, 클라이언트 공통 타입은 `src/client/types.ts`를 사용한다. 공급자별 direct 사용량·모델 조회는 `src/server/providers/*-usage-collector.ts`, TUI 실패 폴백과 채팅 실행·기록·승인·모델 적용은 `ProviderAdapter` 구현에 둔다. Claude TUI 파서는 direct 실패 시 screen-reader 출력과 일반 출력의 `/usage`·`/model` 형식을 계속 처리한다. 클라이언트의 공급자 버튼·라벨·대표 사용량 구간은 `/api/providers` 응답을 기준으로 렌더링한다. 주요 파일 역할은 `CODETREE.md`를 기준으로 확인한다.

공식 Codex/Claude CLI·데스크톱 앱 대비 남은 구현 후보는 `TODO_LIST.md`에 정리한다.

의존성 업데이트는 Dependabot이 매주 npm 운영·개발 패키지와 Docker Actions를 호환 범위별 그룹 PR로 제안한다. Node Docker 이미지는 지원 기준인 22 계열을 유지하고, TypeScript와 better-sqlite3 주요 버전 자동 PR은 제외한다. 이 세 가지 주요 버전 변경은 별도 호환성 및 배포 검증 후 직접 반영한다.
## 검증

```bash
npm run typecheck
npm test
npm run build
npm run test:resources
npm run test:tui
npm run test:lifecycle
```

`test:resources`는 동일 브라우저 문서에서 주요 탭을 반복 전환하고 Chromium GC 전후의 JS heap·DOM·이벤트 리스너 증가를 검사한다. `test:tui`는 실제 Codex·Claude·Grok TUI를 띄워 사용량 명령을 직접 입력하고 화면 파싱을 검증한다. Claude가 fallback을 반환하면 실패로 오인하지 않고 해당 숫자가 신뢰값으로 노출되지 않는 계약을 반복 확인한다. `test:lifecycle`은 실제 PTY에 최소 대화를 입력해 새 세션을 저장하고 종료한 뒤 동일 ID resume를 검증하므로 CLI 사용량이 발생할 수 있다.

`npm run test:ui`는 기본적으로 4399 포트의 Vite 서버를 자동 기동하고 API mock 기반 Chrome 시나리오를 실행한 뒤 서버를 정리한다. 로그인도 mock으로 확인하므로 테스트 계정이 필요 없다.

PR CI도 자동 Vite 서버로 동일 Playwright 시나리오를 실행한다. 검증 스크린샷은 `artifacts/ui-chat-terminal.png`, `artifacts/ui-mobile-menu.png`, `artifacts/ui-file-markdown-preview.png`, `artifacts/ui-file-preview-mobile.png`, `artifacts/ui-pr-diff-split.png`, `artifacts/ui-subagent-manager.png`, `artifacts/ui-agent-integration.png`, `artifacts/ui-usage-snapshot.png`, `artifacts/ui-github-repositories.png`, `artifacts/ui-github-project-popup.png`, `artifacts/ui-project-create.png`, `artifacts/ui-cli-auth-popup.png`에 저장된다.

## 호환성 주의

Claude 기록 JSONL과 Codex TUI 승인 화면은 공급자 내부 형식 변경의 영향을 받을 수 있다. 현재 어댑터와 회귀 검증 기준은 위 기준 버전이다. 사용량 파싱 실패 시 0으로 대체하지 않고 마지막 정상 값과 stale/unavailable 상태를 유지한다.

## 화면 문구와 번역

한국어, 영어, 일본어, 중국어 간체를 지원하기 위한 규칙입니다. 새 화면은 처음부터 이 방식으로 만듭니다.

- 화면 문구는 `t("저장")`처럼 한국어 문장을 그대로 넣습니다. 값은 `t("파일 {count}개", { count })`처럼 자리를 두고 넘깁니다. 문장에 값을 직접 끼우면 번역을 찾지 못합니다.
- 같은 문장을 `src/shared/locales/`의 `en.ts`, `ja.ts`, `zh-CN.ts`에 추가합니다. 영어에서 수에 따라 모양이 바뀌면 `{ one, other }`로 적고 값 이름은 `count`로 합니다.
- 서버가 값이 든 오류를 보낼 때는 `new TextError("파일 {count}개를 찾지 못했습니다", { count }, 404)`를 씁니다.
- 날짜와 숫자는 `formatDate`, `formatNumber`로 적습니다.
- CLI 화면을 알아보는 문구, AI에게 보내는 지시문, 기록에 남기는 문구는 번역하지 않습니다.

`tests/i18n.test.ts`가 빠진 번역, 안 쓰는 번역, 값 자리가 다른 번역, 옮긴 파일에 직접 쓴 한국어를 찾습니다.

기존 화면의 번역이 끝나기 전까지는 `TRANSLATION_READY`가 꺼져 있어 모두에게 한국어로 보이고 언어 설정도 나오지 않습니다.
