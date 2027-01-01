import { describe, expect, it } from "vitest";
import { attachmentName, joinDraft, prependDraft, splitDraft } from "../src/client/lib/draft-attachments";

const PDF = ".web-agent-manager-uploads/7/1798190000000_0a1b2c3d_회의 자료.pdf";
const PNG = ".web-agent-manager-uploads/7/1798190000001_0a1b2c3d_화면.png";

describe("입력창 초안의 첨부", () => {
  it("올린 파일만 카드로 떼고 쓴 글은 줄바꿈까지 그대로 둔다", () => {
    for (const body of ["", "확인해줘", "첫 줄\n", "\n\n", "  들여쓴 글\n둘째 줄  "]) {
      for (const attachments of [[], [PDF], [PDF, PNG]]) expect(splitDraft(joinDraft({ body, attachments }))).toEqual({ body, attachments });
    }
  });

  it("사용자가 직접 적은 다른 첨부 표시와 문장 속 표시는 글로 남긴다", () => {
    const body = "[첨부: artifacts/a.png]\n이 [첨부: x] 는 뭐야";
    expect(splitDraft(body)).toEqual({ body, attachments: [] });
    expect(splitDraft("[첨부: .web-agent-manager-uploads/7/../../etc/passwd]").attachments).toEqual([]);
  });

  it("보내지 못한 글을 되돌릴 때 그 사이 쓴 글과 파일을 지우지 않는다 (#308)", () => {
    const failed = joinDraft({ body: "보내지 못한 글", attachments: [PDF] });
    expect(prependDraft(failed, "")).toBe(failed);
    expect(splitDraft(prependDraft(failed, joinDraft({ body: "새로 쓴 글", attachments: [PNG, PDF] })))).toEqual({ body: "보내지 못한 글\n\n새로 쓴 글", attachments: [PDF, PNG] });
    expect(splitDraft(prependDraft(failed, joinDraft({ body: "", attachments: [PNG] })))).toEqual({ body: "보내지 못한 글", attachments: [PDF, PNG] });
  });

  it("같은 파일은 한 번만 보이고 이름에서 저장용 접두어를 뺀다", () => {
    expect(splitDraft(`[첨부: ${PDF}]\n글\n[첨부: ${PDF}]`)).toEqual({ body: "글", attachments: [PDF] });
    expect(attachmentName(PDF)).toBe("회의 자료.pdf");
    expect(attachmentName("artifacts/a.png")).toBe("a.png");
  });
});
