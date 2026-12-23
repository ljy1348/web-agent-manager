---
name: web-agent-manager-delegate
description: 현재 작업을 web-agent-manager의 다른 Claude·Codex·Grok·Antigravity(agy, Gemini) 자식 채팅에 맡기고 완료 결과를 회수하거나, 여러 에이전트를 토론시켜 결론을 비교한다. 명시적 위임·토론 요청뿐 아니라 다른 공급자의 독립 구현·검토가 정확도를 실질적으로 높이는 복잡한 작업에도 사용한다. 위임받은 자식이 부모에게 질문할 때도 사용한다.
---

# web-agent-manager 작업 전달

1. 전달 전에 `web_agent_manager_get_context`로 원본 채팅의 현재 상태를 읽는다. 현재 채팅 번호를 모르면 프로젝트 채팅 목록에서 같은 공급자의 최근 실행 채팅을 확인하되 확신할 수 없으면 `sourceChatId`를 생략한다.
2. 대상 채팅 번호가 있으면 `targetChatId`를 그대로 사용한다. 번호가 없으면 프로젝트와 다른 `provider`(`codex`·`claude`·`grok`·`antigravity`)를 명시하고 `createNew: true`로 독립 자식 채팅을 만든다.
3. 사용자가 모델·추론 강도를 정했으면 먼저 `web_agent_manager_list_models`로 그 공급자의 실제 목록을 확인하고, `createNew: true`와 함께 `model`(목록의 `id`)과 필요하면 `effort`를 넘긴다. 이름이 정확히 일치하지 않으면(예: "SOL 6.1" → `gpt-6.1-sol`) 목록에서 가장 가까운 값을 사용자에게 확인받는다. 공급자 설정 파일(`~/.codex/config.toml` 등)이나 지난 기록을 뒤져 모델 유무를 판단하지 않는다 — WAM이 실행하는 CLI 설정 위치와 다를 수 있다. 기존 채팅(`targetChatId`)에는 모델을 지정할 수 없다.
4. 프롬프트에는 원본 채팅 번호, 완료된 내용, 남은 작업, 검증 기준, 결과 보고 형식을 포함한다.
5. 부모가 결과를 받아 현재 작업에 반영해야 하면 `web_agent_manager_delegate_and_wait`를 사용한다. 반환된 `result.response`를 그대로 신뢰하지 말고 현재 코드·검증 결과와 대조한 뒤 최종 결론에 병합한다.
6. 병렬로 맡기고 나중에 확인할 때만 `web_agent_manager_delegate` 후 `web_agent_manager_wait_delegation`을 사용한다.
7. 재시도할 수 있는 호출에는 동일한 `idempotencyKey`를 사용해 중복 전송을 막는다.
8. 전달받은 작업을 다시 넘기면 이전 `delegationId`를 `parentDelegationId`로 넣는다. 서버가 자기 호출·조상 재호출·4단계 초과를 차단한다.
9. 사용자가 명시하지 않은 자율 위임은 복잡한 구현·보안 검토·교차 검증처럼 이점이 분명할 때 한 번만 사용한다. 단순 질문이나 사소한 수정은 직접 처리한다.
10. 자식 채팅은 끝난 뒤에도 30분 동안 열려 있고, 닫힌 뒤에도 대화가 이어진다. 같은 일의 수정·추가 작업은 새 자식을 만들지 말고 `targetChatId`에 그 자식 번호를 넣어 이어서 시킨다.
11. MCP가 없으면 아래 CLI로 같은 구조화 API를 호출한다.

```bash
WEB_AGENT_MANAGER_ROOT="$(dirname "$(dirname "$(realpath .agents/skills/web-agent-manager-delegate 2>/dev/null || realpath .claude/skills/web-agent-manager-delegate 2>/dev/null || realpath .grok/skills/web-agent-manager-delegate)")")"
npm --silent --prefix "$WEB_AGENT_MANAGER_ROOT" run agent -- call models.list '{"provider":"codex"}'
npm --silent --prefix "$WEB_AGENT_MANAGER_ROOT" run agent -- call delegation.send_wait '{"sourceChatId":160,"projectId":1,"provider":"claude","createNew":true,"prompt":"#160의 남은 작업을 이어서 완료하고 검증 결과를 보고하세요.","idempotencyKey":"160-to-claude-finalize","timeoutSeconds":300}'
```

사용자가 단순히 세션을 참고하라고 했으면 메시지를 보내지 않는다. 명시적 위임 요청 또는 9번의 제한된 자율 위임 조건에서만 전달한다.

## 알맞은 모델과 계정 고르기

- 사용자가 공급자나 모델을 정하지 않은 새 작업은 직접 고르지 말고 `work`에 작업 종류(`kind`)와 난이도(`difficulty`)를 적는다. 서버가 설정의 `작업 자동 배정` 표, 벤치마크, 남은 한도를 보고 모델과 계정을 고른다. `provider`는 비운다.
- 난이도는 솔직하게 적는다. `easy`는 방법이 정해진 작은 수정, `medium`은 보통 기능 하나, `hard`는 설계나 원인 분석이 필요한 작업이다. 빌드나 전체 테스트를 돌리면 `load: "heavy"`를 넣는다. 특정 운영체제나 GPU가 필요하면 `os`, `gpu`를 넣는다.
- 사용자가 공급자·모델·계정 가운데 일부만 정했으면 그 값만 `provider`·`model`·`account`에 넣고 `work`도 함께 적는다. 정한 값은 바뀌지 않는다.
- 다른 컴퓨터에서 해도 되는 작업이면 `computer: "auto"`를 넣는다. 아래 "다른 컴퓨터에 맡기기"의 조건(커밋하지 않은 변경 없음, 결과는 브랜치로 받기)을 만족할 때만 쓴다.
- 결과의 `route`에 고른 컴퓨터·계정·모델과 이유가 있다. 사용자에게 보고할 때 어디에 맡겼는지 짧게 밝힌다. 맡길 곳이 없다는 오류가 나오면 이유를 사용자에게 알리고, 임의로 다른 모델을 고르지 않는다.

## 다른 컴퓨터에 맡기기

- 사용자가 다른 컴퓨터에서 하라고 하면 `web_agent_manager_list_computers`로 이름과 연결 상태를 확인하고, 위임 도구에 `computer`를 넣는다. 사용자가 말하지 않았으면 이 컴퓨터에서 한다.
- 그 컴퓨터에 같은 저장소가 프로젝트로 등록돼 있어야 한다. 같은 저장소가 여러 개라는 오류가 나오면 `remoteProjectPath`로 고른다. 모델을 정하려면 `web_agent_manager_list_models`에도 `computer`를 넣어 그쪽 목록을 확인한다.
- 그 컴퓨터에는 지금 폴더의 커밋하지 않은 변경이 없다. 필요한 변경은 먼저 브랜치로 올리거나 프롬프트에 적고, 기준이 되는 브랜치와 커밋을 알려 준다.
- 바뀐 파일도 그 컴퓨터에 남는다. 결과를 여기에서 써야 하면 브랜치 이름을 정해 주고 푸시까지 시킨다. 푸시를 사용자가 허락하지 않았으면 먼저 묻는다.
- 이어서 시킬 때는 `computer`와 그 컴퓨터의 `targetChatId`를 함께 넣는다. 채팅 번호는 컴퓨터마다 따로다.
- 연결이 끊긴 작업은 실패가 아니다. 다시 맡기지 말고 `web_agent_manager_wait_delegation`으로 다시 기다린다.

## 질문과 답변

- **자식일 때**: 결과가 달라질 만큼 요구가 애매하면 `web_agent_manager_ask_parent`에 위임 메시지 끝의 `delegationId`와 질문을 넣는다. 선택지와 추천안을 함께 적는다. 호출한 뒤에는 추측해 진행하거나 반복 조회하지 말고 턴을 마친다. 답은 새 메시지로 온다. 사소한 선택은 묻지 말고 직접 정해 결과에 밝힌다. 한 작업에서 최대 5번 물을 수 있다.
- **부모일 때**: 대기 도구가 `question`을 돌려주거나 질문 메시지가 오면 `web_agent_manager_answer_question`으로 답하고 `web_agent_manager_wait_delegation`으로 다시 기다린다. 사용자가 결정할 내용이면 먼저 사용자에게 묻는다. 답 대신 새 작업을 보내지 않는다.

## 토론

1. 사용자가 토론을 요청했을 때만 `web_agent_manager_start_discussion`을 쓴다. 기본은 5라운드이고 남은 쟁점이 없으면 일찍 끝난다. 사용자가 라운드 수를 말했을 때만 `maxRounds`를 줄인다. 사용자가 쟁점이 없을 때까지 하라고 하면 `untilResolved: true`를 넣는다(안전 상한 30라운드). 참가자 2명이면 답변이 최대 10번 나오므로 사용량이 든다.
2. `participants`는 보통 2~3명이다. 최대 인원과 동시 토론 수는 서버 CPU·여유 메모리에 따라 서버가 정하고(최대 6명), 넘으면 가능한 수를 알려 준다. 참가자는 모두 새 채팅이며 현재 채팅은 사회자다. 사용자가 "너랑 Codex랑"이라고 하면 자기 공급자도 참가자로 넣는다. 인원을 정하지 않았으면 서로 다른 공급자 2명으로 한다.
3. 참가자는 현재 대화를 모른다. `topic`에 결정할 질문, 배경, 관련 파일, 판단 기준을 모두 적고, 자신의 의견은 중립을 위해 적지 않는다.
4. 시작한 뒤에는 사용자에게 알리고 턴을 마친다. 반복 조회하지 않는다. 주제와 의견은 서버가 토론 파일로 주고받고, 끝나면 현재 채팅에 결과 파일 경로가 새 메시지로 온다.
5. 결과가 오면 최종 의견 파일(`result.md`)을 끝까지 읽는다. 이전 라운드 파일은 입장이 바뀐 이유나 빠진 의견을 확인할 때만 읽는다. 중요한 사실 주장을 직접 확인하고 합의한 것·끝까지 갈린 것·추천안을 구분해 정리한다. 갈린 부분은 사용자가 결정하게 한다.
6. 끝난 토론을 더 하려면 새로 시작하지 말고 `web_agent_manager_continue_discussion`으로 이어간다. 참가자가 앞선 대화를 그대로 기억한다.
   - 기본 5라운드를 더하고 남은 쟁점이 없으면 일찍 끝난다. `untilResolved: true`면 쟁점이 없을 때까지 한다.
   - `message`에 새 질문이나 확인한 사실을 적으면 참가자 모두에게 전달된다. 이미 합의한 토론은 `message`가 있어야 이어간다. 사용자의 말을 전할 때는 사용자의 말이라고 밝힌다.
   - 사용자가 요청했을 때 이어간다. 스스로 이어가는 것은 남은 쟁점이 결론을 바꿀 만큼 중요할 때 토론마다 한 번만 하고, 그래도 갈리면 사용자에게 결정을 맡긴다.
7. 참가자의 파일 수정 금지는 지시로만 막는다. 토론 뒤 작업 폴더에 예상하지 못한 변경이 있으면 사용자에게 알린다.
