import type { VirtualItem } from "@tanstack/react-virtual";
export type Tab = "overview" | "chat" | "files" | "instructions" | "git" | "schedules" | "tools" | "computers" | "settings";

export type Json = Record<string, any>;

export interface ApprovalAction {
  decision: string;
  label: string;
  className?: string;
}

export interface ChatActivity {
  label: string;
  className: string;
}

export interface ChatScrollState {
  userScrolled: boolean;
  // 고르던 글을 놓는다. 글을 보냈으면 고르는 중이었어도 맨 아래로 따라간다(#374).
  releaseText?: () => void;
  prevChatId: number | null;
  scrollTop: number;
  // 다른 화면에 다녀와도 같은 자리로 돌아가도록 잰 메시지 높이를 보관한다(#136).
  measurements?: VirtualItem[];
  // 화면 맨 위에 걸친 메시지와, 그 메시지 안에서 몇 px 내려와 있는지.
  anchor?: { key: VirtualItem["key"]; offset: number };
  // 마지막으로 이동을 마친 검색 결과. 다른 탭에 다녀와도 같은 자리로 다시 끌려가지 않게 한다(#162).
  focusNonce?: number;
}
