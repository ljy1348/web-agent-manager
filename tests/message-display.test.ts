import { askParentFooter } from "../src/server/services/delegation-questions";
import { describe, expect, it } from "vitest";
import { automaticMessage, splitMessageContent, mergeMessages, nextOptimisticTargetCount, reconcileOptimisticMessages, appendDispatchedOptimisticMessage, hasMessageGap, replaceWithLatestMessages, summarizeToolSteps, toolStepTitle, withoutToolDetails, withToolStepRows } from "../src/client/message-display";

describe("채팅 메시지 표시", () => {
  it("응답에 섞인 도구 내용을 접을 상세로 분리한다", () => {
    const display = splitMessageContent({ role: "assistant", kind: "text", content: "최종 응답입니다.\n[도구: Bash]\n{\"command\":\"git diff\"}" });
    expect(display.primary).toBe("최종 응답입니다.");
    expect(display.details[0]).toContain("git diff");
    expect(display.detailLabel).toBe("변경사항 보기");
  });

  it("diff 코드 블록은 본문에서 숨긴다", () => {
    const display = splitMessageContent({ role: "assistant", content: "수정했습니다.\n```diff\n-old\n+new\n```" });
    expect(display.primary).toBe("수정했습니다.");
    expect(display.details[0]).toContain("-old");
    expect(display.detailLabel).toBe("변경사항 보기");
  });

  it("도구 역할 메시지는 전체를 접는다", () => {
    const display = splitMessageContent({ role: "tool", kind: "function_call_output", content: "긴 실행 결과" });
    expect(display.primary).toBe("");
    expect(display.details).toEqual(["긴 실행 결과"]);
    expect(display.detailLabel).toBe("도구 실행 내용 보기");
  });
});

describe("WAM 자동 메시지", () => {
  const id = "0e101a2a-5a6d-4095-ba76-95b22a529010";
  const read = (content: string, role = "user") => automaticMessage({ role, kind: "text", content });

  it("나눠 맡긴 작업의 안내와 결과를 접어 보여 준다 #170", () => {
    expect(read("[WAM 오케스트레이션] 사용자가 이 채팅의 오케스트레이션을 켰습니다. 앞으로…")).toMatchObject({ label: "오케스트레이션 켜짐" });
    expect(read("[WAM 오케스트레이션] 사용자가 이 채팅의 오케스트레이션을 껐습니다. 앞서…")).toMatchObject({ label: "오케스트레이션 꺼짐" });
    expect(read(`[WAM 오케스트레이션 결과] 주문 기능 — 완료 3개 (orchestrationId: ${id})\n\n작업별 결과`)).toMatchObject({ label: "나눠 맡긴 작업 결과", summary: "주문 기능 — 완료 3개" });
    expect(read(`[WAM 오케스트레이션] "주문 기능"이 나아가지 못하고 있습니다(orchestrationId: ${id}).`)).toMatchObject({ label: "나눠 맡긴 작업이 멈춤", summary: "주문 기능" });
    const footer = `\n\n---\n[WAM 위임 안내] 부모 채팅은 #7입니다. 결과가 달라질 만큼 (delegationId: ${id}).`;
    expect(read(`[WAM 오케스트레이션] 커밋하지 않은 파일이 있습니다: a.ts${footer}`)).toMatchObject({ label: "맡긴 작업 이어서 하기", summary: "커밋하지 않은 파일이 있습니다: a.ts" });
    // 맡은 채팅에서는 실제로 시킨 내용만 보이고 안내문은 감춘다.
    expect(read(`API를 만드세요.\n\n---\n\n본문의 구분선\n\n---\n[WAM 오케스트레이션 안내] "주문 기능"을 나눈 작업입니다.\n- 규칙${footer}`)).toEqual({ label: "채팅 #7에서 맡긴 작업", summary: null, body: "API를 만드세요.\n\n---\n\n본문의 구분선" });
  });

  it("토론·위임 메시지를 종류별로 알아보고 한 줄로 줄인다", () => {
    expect(read(`[WAM 토론 결과] 남은 쟁점이 없어 종료 (2라운드, discussionId: ${id})\n\n참가자:\n- A`)).toMatchObject({ label: "토론 결과", summary: "남은 쟁점이 없어 종료 · 2라운드" });
    expect(read("[WAM 토론 1라운드 · 독립 의견] 당신은 참가자 B입니다.")).toMatchObject({ label: "토론 질문", summary: "1라운드 · 독립 의견" });
    expect(read("[WAM 토론 3라운드 · 검토와 반박] 다른 참가자의 직전 의견 파일을 끝까지 읽으세요.")).toMatchObject({ summary: "3라운드 · 검토와 반박" });
    expect(read("[WAM 위임] 부모 채팅 #12이 질문에 답했습니다. 이어서 끝내세요.\n\n질문: 색은?\n\n답변: 파랑")).toMatchObject({ label: "부모 채팅의 답변", summary: "파랑" });
    expect(read("[WAM 위임] 작업을 맡긴 자식 채팅 #34(정리)이 질문하고 답을 기다립니다.\n\n질문: 색은?")).toMatchObject({ label: "자식 채팅 #34의 질문", summary: "색은?" });
  });

  it("위임받은 요청은 안내 문구만 빼고 내용을 펼쳐 둔다", () => {
    expect(read("테스트를 보강하세요.\n\n---\n[WAM 위임 안내] 부모 채팅은 #12입니다. 애매하면 질문하세요.")).toEqual({ label: "채팅 #12에서 맡긴 작업", summary: null, body: "테스트를 보강하세요." });
    // 영어로 쓰라는 안내까지 붙은 실제 글도 모두 감춘다(#413).
    expect(read("테스트를 보강하세요." + askParentFooter("d1", "#12"))).toMatchObject({ body: "테스트를 보강하세요." });
  });

  it("사용자가 비슷한 말을 직접 쓴 메시지와 응답은 건드리지 않는다", () => {
    expect(read("[WAM 토론 결과] 이거 왜 이래?")).toBeNull();
    expect(read("이거 봐줘\n[WAM 토론 1라운드 · 독립 의견] 당신은 참가자 B입니다.")).toBeNull();
    expect(read("[WAM 토론 1라운드 · 독립 의견] 당신은 참가자 B입니다.", "assistant")).toBeNull();
  });
});

describe("메시지 병합", () => {
  it("기록에 남지 않는 슬래시 명령은 맨 아래에 붙박이지 않고 보낸 시각 자리에 둔다", () => {
    const command = { id: "optimistic:1", role: "user", content: "/status", optimistic: true, deliveryState: "command_sent", createdAt: "2026-12-22T00:00:01.000Z" };
    const pending = { id: "optimistic:2", role: "user", content: "보내는 중", optimistic: true, deliveryState: "starting", createdAt: "2026-12-22T00:00:00.500Z" };
    const recorded = [{ id: "a", role: "user", createdAt: "2026-12-22T00:00:00.000Z" }, { id: "b", role: "user", createdAt: "2026-12-22T00:00:02.000Z" }];
    expect(mergeMessages(recorded, [command, pending]).map((item) => item.id)).toEqual(["a", "optimistic:1", "b", "optimistic:2"]);
  });

  it("뒤에 보낸 글이 먼저 기록되면 앞의 글을 보낸 자리에 전달 확인 필요로 둔다 (#194)", () => {
    const lost = { id: "optimistic:1", role: "user", content: "묻힌 글", optimistic: true, deliveryState: "starting", requiredRecordedCount: 1, createdAt: "2026-12-24T09:00:00.000Z" };
    const later = { id: "b", role: "user", content: "다시 보낸 글", createdAt: "2026-12-24T09:01:00.000Z" };
    const answer = { id: "c", role: "assistant", content: "답변", createdAt: "2026-12-24T09:01:10.000Z" };
    const merged = reconcileOptimisticMessages([lost], [later, answer]);
    expect(merged.map((item) => item.id)).toEqual(["optimistic:1", "b", "c"]);
    expect(merged[0].deliveryState).toBe("delivery_unknown");
    // 다음 갱신에서도 자리를 지키고, 늦게라도 기록되면 사라진다.
    expect(reconcileOptimisticMessages(merged, []).map((item) => item.id)).toEqual(["optimistic:1", "b", "c"]);
    const recorded = { id: "a", role: "user", content: "묻힌 글", createdAt: "2026-12-24T09:01:20.000Z" };
    expect(reconcileOptimisticMessages(merged, [recorded]).map((item) => item.id)).toEqual(["b", "c", "a"]);
    // 앞서 보낸 글만 기록됐으면 아직 기다리는 중이다.
    const earlier = { id: "z", role: "user", content: "앞의 글", createdAt: "2026-12-24T08:59:00.000Z" };
    expect(reconcileOptimisticMessages([lost], [earlier])[1].deliveryState).toBe("starting");
  });

  it("겹치는 페이지를 id로 중복 제거하고 시간순 정렬한다", () => {
    const older = [{ id: "a", createdAt: "2026-07-07T00:00:00.000Z" }, { id: "b", createdAt: "2026-07-07T00:00:01.000Z" }];
    const latest = [{ id: "b", createdAt: "2026-07-07T00:00:01.000Z" }, { id: "c", createdAt: "2026-07-07T00:00:02.000Z" }];
    expect(mergeMessages(older, latest).map((message) => message.id)).toEqual(["a", "b", "c"]);
  });

  it("실제 기록이 생긴 입력만 확정하고 나머지 작업 중 큐 메시지를 보존한다", () => {
    const current = [
      { id: "known", role: "assistant", content: "진행 중", createdAt: "2026-07-07T00:00:00.000Z" },
      { id: "optimistic-1", role: "user", content: "같은 후속 명령", createdAt: "2026-07-07T00:00:01.000Z", optimistic: true },
      { id: "optimistic-2", role: "user", content: "같은 후속 명령", createdAt: "2026-07-07T00:00:02.000Z", optimistic: true },
    ];
    const assistantOnly = [
      { id: "known", role: "assistant", content: "진행 중", createdAt: "2026-07-07T00:00:00.000Z" },
      { id: "progress", role: "assistant", content: "계속 진행", createdAt: "2026-07-07T00:00:03.000Z" },
    ];
    const preserved = reconcileOptimisticMessages(current, assistantOnly);
    expect(preserved.filter((item) => item.optimistic).map((item) => item.id)).toEqual(["optimistic-1", "optimistic-2"]);

    const oneRecorded = reconcileOptimisticMessages(preserved, [...assistantOnly, {
      id: "actual-user-1",
      role: "user",
      content: "같은 후속 명령",
      createdAt: "2026-07-07T00:00:04.000Z",
    }]);
    expect(oneRecorded.filter((item) => item.optimistic).map((item) => item.id)).toEqual(["optimistic-2"]);
    // 아직 JSONL에 기록되지 않은 대기 메시지는 이전 턴 응답 뒤에 고정돼 중간에 끼어들지 않는다.
    expect(preserved.map((item) => item.id)).toEqual(["known", "progress", "optimistic-1", "optimistic-2"]);
  });

  it("공백·줄바꿈 차이나 직전 폴링 경합이 있어도 중복 낙관적 메시지를 남기지 않고 동일 대기 큐는 정확히 1:1 확정한다", () => {
    const base = [
      { id: "u0", role: "user", content: "계속", createdAt: "2026-07-07T00:00:00.000Z" },
      { id: "a0", role: "assistant", content: "작업 중", createdAt: "2026-07-07T00:00:01.000Z" },
    ];
    const req1 = nextOptimisticTargetCount(base, "계속  \r\n");
    const withOpt1 = [...base, { id: "opt-1", role: "user", content: "계속  \r\n", createdAt: "2026-07-07T00:00:02.000Z", optimistic: true, requiredRecordedCount: req1 }];
    const req2 = nextOptimisticTargetCount(withOpt1, "계속");
    const withOpt2 = [...withOpt1, { id: "opt-2", role: "user", content: "계속", createdAt: "2026-07-07T00:00:03.000Z", optimistic: true, requiredRecordedCount: req2 }];

    expect(req1).toBe(2);
    expect(req2).toBe(3);

    // 실제 기록이 아직 u0 하나뿐이면 opt-1, opt-2 둘 다 유지되며 응답 뒤에 놓인다.
    const stillWaiting = reconcileOptimisticMessages(withOpt2, [...base, { id: "a1", role: "assistant", content: "진행 중", createdAt: "2026-07-07T00:00:04.000Z" }]);
    expect(stillWaiting.map((m) => m.id)).toEqual(["u0", "a0", "a1", "opt-1", "opt-2"]);

    // u1("계속", 공백 제거됨)이 기록되면 opt-1만 사라지고 opt-2는 남는다.
    const afterFirst = reconcileOptimisticMessages(stillWaiting, [
      ...base,
      { id: "a1", role: "assistant", content: "진행 중", createdAt: "2026-07-07T00:00:04.000Z" },
      { id: "u1", role: "user", content: "계속", createdAt: "2026-07-07T00:00:05.000Z" },
    ]);
    expect(afterFirst.map((m) => m.id)).toEqual(["u0", "a0", "a1", "u1", "opt-2"]);

    // u2까지 기록되면 opt-2도 중복 없이 사라진다.
    const afterSecond = reconcileOptimisticMessages(afterFirst, [
      ...base,
      { id: "a1", role: "assistant", content: "진행 중", createdAt: "2026-07-07T00:00:04.000Z" },
      { id: "u1", role: "user", content: "계속", createdAt: "2026-07-07T00:00:05.000Z" },
      { id: "u2", role: "user", content: "계속", createdAt: "2026-07-07T00:00:06.000Z" },
    ]);
    expect(afterSecond.map((m) => m.id)).toEqual(["u0", "a0", "a1", "u1", "u2"]);
  });

  it("히스토리가 dispatch 알림보다 먼저 도착해 이미 기록된 큐 메시지는 중복 낙관적 말풍선을 추가하지 않는다", () => {
    const alreadyRecorded = [
      { id: "u1", role: "user", content: "배포 확인해줘", createdAt: "2026-12-21T01:00:01.000Z" },
      { id: "a1", role: "assistant", content: "확인했습니다.", createdAt: "2026-12-21T01:00:03.000Z" },
    ];
    const skipped = appendDispatchedOptimisticMessage(alreadyRecorded, {
      id: "queue-1",
      text: "배포 확인해줘",
      sentAt: "2026-12-21T01:00:00.500Z",
    });
    expect(skipped).toHaveLength(2);
    expect(skipped.some((m) => m.optimistic)).toBe(false);

    // 반대로 과거(1분 전)에 같은 문구를 보냈고 방금 다시 발사한 경우엔 정상적으로 낙관적 말풍선을 추가한다.
    const oldRecorded = [
      { id: "u0", role: "user", content: "계속", createdAt: "2026-12-21T00:58:00.000Z" },
      { id: "a0", role: "assistant", content: "진행 완료", createdAt: "2026-12-21T00:58:10.000Z" },
    ];
    const appended = appendDispatchedOptimisticMessage(oldRecorded, {
      id: "queue-2",
      text: "계속",
      sentAt: "2026-12-21T01:00:00.000Z",
    });
    expect(appended).toHaveLength(3);
    expect(appended[2]).toMatchObject({ id: "optimistic:queue:queue-2", requiredRecordedCount: 2, optimistic: true });
  });
});

describe("뒤로 가 있던 동안 한 페이지보다 많이 쌓인 기록 (#128)", () => {
  const at = (minute: number) => `2026-12-23T00:${String(minute).padStart(2, "0")}:00.000Z`;
  const row = (minute: number, role = "assistant", content = `기록 ${minute}`) => ({ id: `m${minute}`, role, content, createdAt: at(minute) });
  const bubble = (minute: number, content: string, deliveryState = "starting") => ({ id: `optimistic:${minute}`, role: "user", content, createdAt: at(minute), optimistic: true, deliveryState, requiredRecordedCount: 3 });

  it("이어지지 않는 페이지만 빈 구간으로 본다", () => {
    expect(hasMessageGap([row(1), row(2)], [row(2), row(3)])).toBe(false);
    expect(hasMessageGap([row(1), row(2)], [row(8), row(9)])).toBe(true);
    expect(hasMessageGap([bubble(1, "ㅇㅇ")], [row(8)])).toBe(false);
    expect(hasMessageGap([row(1)], [])).toBe(false);
  });

  it("빈 구간에서 처리된 말풍선은 지우고 최신 구간으로 바꾼다", () => {
    const next = replaceWithLatestMessages([row(1), bubble(2, "ㅇㅇ")], [row(8), row(9)]);
    expect(next.map((item) => item.id)).toEqual(["m8", "m9"]);
  });

  it("아직 기록되지 않은 말풍선과 전달이 불확실한 말풍선은 남기고, 새 구간 기준으로 확정한다", () => {
    const waiting = replaceWithLatestMessages([row(1), bubble(2, "확인해줘", "delivery_unknown"), bubble(10, "ㅇㅇ")], [row(7, "user", "ㅇㅇ"), row(8)]);
    expect(waiting.map((item) => item.id)).toEqual(["m7", "m8", "optimistic:2", "optimistic:10"]);
    const settled = reconcileOptimisticMessages(waiting, [row(8), row(11, "user", "ㅇㅇ")]);
    // 전달이 불확실한 글은 지우지 않되, 뒤의 글이 기록됐으므로 보낸 시각 자리에 둔다(#194).
    expect(settled.map((item) => item.id)).toEqual(["optimistic:2", "m7", "m8", "m11"]);
  });

  it("같은 문구를 두 번 보냈고 하나만 기록됐으면 나머지 하나는 남긴다", () => {
    const waiting = replaceWithLatestMessages([row(1), bubble(9, "계속"), bubble(10, "계속")], [row(8), row(9, "user", "계속")]);
    expect(waiting.map((item) => item.id)).toEqual(["m8", "m9", "optimistic:10"]);
    const both = replaceWithLatestMessages([row(1), bubble(9, "계속"), bubble(10, "계속")], [row(8), row(9, "user", "계속"), row(10, "user", "계속")]);
    expect(both.map((item) => item.id)).toEqual(["m8", "m9", "m10"]);
    expect(reconcileOptimisticMessages(waiting, [row(9, "user", "계속"), row(10, "user", "계속")]).map((item) => item.id)).toEqual(["m8", "m9", "m10"]);
  });
});

describe("숨은 도구 실행 요약(#130)", () => {
  const tool = (id: string, name: string, input: unknown) => ({ id, role: "assistant", kind: "tool_use", content: `[도구: ${name}]\n${JSON.stringify(input, null, 2)}` });

  it("같은 파일을 여러 번 고쳐도 파일 하나로 세고 명령과 나머지를 나눈다", () => {
    const details = [tool("1", "Edit", { file_path: "/w/a.ts" }), tool("2", "Edit", { file_path: "/w/a.ts" }), tool("3", "Write", { file_path: "/w/b.ts" }), tool("4", "Bash", { command: "npm test" }), tool("5", "Read", { file_path: "/w/c.ts" })].map((item) => item.content);
    expect(summarizeToolSteps(details)).toBe("파일 2개 수정, 명령 1개 실행, 도구 1번 사용");
    expect(toolStepTitle(details[3])).toBe("Bash · npm test");
    expect(toolStepTitle("[도구 결과]\nok")).toBe("결과");
  });

  it("앞 메시지 뒤에 한 줄로 모으고, 불러온 구간의 맨 앞은 만들지 않는다", () => {
    const rows = withToolStepRows([
      tool("0", "Bash", { command: "앞부분이 잘린 실행" }),
      { id: "u", role: "user", kind: "text", content: "고쳐줘" },
      tool("1", "Bash", { command: "ls" }),
      { id: "r", role: "tool", kind: "tool_result", content: "[도구 결과]\na" },
      { id: "s", role: "system", kind: "project_instructions", content: "지침" },
      { id: "a", role: "assistant", kind: "text", content: "고쳤습니다." },
    ]);
    expect(rows.map((row) => row.id)).toEqual(["u", "steps:u", "a"]);
    expect(rows[1]).toMatchObject({ kind: "tool_steps", summary: "명령 1개 실행, 자동 기록 1개" });
    expect((rows[1].details as Array<{ title: string }>).map((detail) => detail.title)).toEqual(["Bash · ls", "결과", "프로젝트 지침"]);
  });

  it("도구 이름을 남기지 않는 공급자는 실행 횟수만 센다", () => {
    const rows = withToolStepRows([{ id: "u", role: "user", content: "확인" }, { id: "t", role: "tool", kind: "tool_result", content: "출력" }]);
    expect(rows[1].summary).toBe("도구 1번 사용");
  });

  it("답변에 든 diff는 상세를 켰을 때 한 줄로 나오고, 끄면 글만 남는다", () => {
    const messages = [{ id: "a", role: "assistant", kind: "text", content: "고쳤습니다.\n```diff\n+new\n```" }, tool("1", "Bash", { command: "ls" })];
    expect(withToolStepRows(messages.slice(0, 1))[1].summary).toBe("변경 내용 1개");
    expect(withoutToolDetails(messages).map((row) => row.id)).toEqual(["a"]);
  });
});
