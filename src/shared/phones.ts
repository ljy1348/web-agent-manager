import type { Message } from "./i18n";

// AI가 다루는 휴대폰(#372)을 화면과 서버가 함께 쓰는 형식.
// WAM 화면의 바탕에 다는 id. 휴대폰을 조작하는 AI가 브라우저로 연 WAM도 앱이 알아본다. 안드로이드의 PhoneScreen.WAM_PAGE_ID와 같아야 한다.
export const WAM_PAGE_ID = "wam-page";

// ready는 지금 이어져 있음, asleep은 부르면 깨어남, away는 앱을 열어야 이어짐, off는 휴대폰에서 켜지 않음, old는 새 앱이 필요함이다.
export type PhoneStatus = "ready" | "asleep" | "away" | "off" | "old";
export interface PhoneInfo { id: string; name: string; status: PhoneStatus }

// payment는 결제 단추, card는 카드 정보 입력이다. 그 밖의 조작은 묻지 않는다.
export interface PhoneApproval { id: string; chatId: number; kind: "payment" | "card"; phone: string; app: string; summary: string; summaryText?: Message }

// 채팅 위에 보일 상태. active면 AI가 이 휴대폰을 쓰는 중이고, stopped면 사용자가 멈춘 뒤다.
export interface PhoneState { chatId: number; phone: string | null; active: boolean; stopped: boolean; approval: PhoneApproval | null }

// 화면에 있는 것 하나. ref가 있으면 누르거나 쓸 수 있다. box는 왼쪽, 위, 오른쪽, 아래다.
// name은 안의 글을 이어 붙인 것이다(아주 길면 잘렸다고 적는다). gesture면 단추가 아니라 그 자리를 손가락으로 누르게 된다.
// package는 화면을 나눠 옆에 띄운 다른 앱의 것일 때만 있다.
export interface PhoneElement { ref?: string; role: string; name: string; value?: string; hint?: string; id?: string; states?: string[]; secret?: boolean; gesture?: boolean; package?: string; box: [number, number, number, number]; depth: number }
// behind는 AI에게 보이지 않지만 사진에는 나오는 것(창 뒤에 비치는 화면, 길어서 뺀 뒤쪽)이다. 가릴 칸을 찾을 때만 쓴다. unseen이면 그것도 다 읽지 못했다.
// wam은 WAM이 (뒤에 비치거나 옆에 나란히라도) 보이는 화면이다.
// apps는 옆에 띄운 다른 앱의 이름이다.
export interface PhoneScreen { app: string; package: string; width: number; height: number; elements: PhoneElement[]; more?: boolean; behind?: PhoneElement[]; unseen?: boolean; wam?: boolean; apps?: Record<string, string> }

export interface PhoneTarget { ref?: string; name?: string; x?: number; y?: number }
export type PhoneCommand =
  // hide는 사진에서 칠해 가릴 자리다.
  | { type: "read"; screenshot: boolean; hide?: Array<PhoneElement["box"]> }
  // label은 감사 기록에 남길 누른 것의 이름이다. 비밀번호 숫자처럼 남기면 안 되는 것은 가려서 준다. pays는 AI가 돈이 나간다고 밝힌 것이고, 메인이 다른 컴퓨터의 조작을 더 엄하게 볼 때만 쓴다.
  | { type: "act"; action: PhoneAction; label?: string; pays?: boolean; at?: PhoneTarget; to?: PhoneTarget; text?: string; submit?: boolean; direction?: "up" | "down" | "left" | "right" };
export const PHONE_ACTIONS = ["tap", "long_press", "drag", "swipe", "type", "back", "home", "recents"] as const;
export type PhoneAction = typeof PHONE_ACTIONS[number];

// 휴대폰은 누르기 바로 앞에 지금 화면을 보내 해도 되는지 묻고, go일 때만 한다. clock이 있으면 결제를 허용한 것이라, 답을 받는 사이에 화면의 글이나 값이 하나라도 달라졌으면 다시 묻고 칸의 글을 다시 쓰지 않는다.
// clock은 흘러도 되는 남은 시간을 찾는 정규식이다. 무엇이 시계인지는 서버만 정한다.
export interface PhoneVerdict { go: boolean; clock?: string }
export type PhoneCheck = (screen: PhoneScreen | undefined) => PhoneVerdict | Promise<PhoneVerdict>;

// 휴대폰의 답. changed는 누를 것이 그사이 바뀜, user는 사용자가 만지는 중, stopped는 휴대폰에서 멈춤, refused는 앱이 막은 것이다.
export interface PhoneReply {
  status: "ok" | "locked" | "changed" | "user" | "stopped" | "refused" | "failed";
  message?: string;
  // 조작을 시작했는지. false면 아무것도 누르지 않았다.
  acted?: boolean;
  // 휴대폰에서 멈춘 지 얼마나 됐는지. 그 뒤에 사용자가 다시 시켰으면 이어서 한다.
  agoMs?: number;
  screen?: PhoneScreen;
  image?: { data: string; mimeType: string };
  // 화면 찍기를 막은 앱이라 사진을 주지 못했다.
  imageBlocked?: boolean;
}

// 휴대폰에서 누른 멈추기. computer는 연결된 컴퓨터의 이름이고, 이 서버의 채팅이면 null이다. 전하지 못했으면 던져서 휴대폰이 다시 알리게 한다.
export type PhoneStopListener = (chatId: number, computer: string | null, at: number) => unknown;

// 누가 시킨 일인지. computer는 연결된 컴퓨터의 채팅일 때만 있다.
export interface PhoneCaller { chatId: number; title: string; userId: number | null; user?: string; computer?: { id: string; name: string } }

// 휴대폰이 아무것도 누르지 않은 것이 확실한지
export const untouched = (reply: PhoneReply): boolean => reply.status === "changed" || reply.acted === false;
