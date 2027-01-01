// 다른 컴퓨터의 채팅이 쓰는 브라우저 자리의 active 값(#396). 일반 목록과 작업에는 1인 것만 나오므로 사용자의 프로젝트와 섞이지 않는다.
export const SEAT_PROJECT = 3;

// 채팅의 브라우저가 있는 곳. nodeId가 null이면 채팅이 도는 컴퓨터다. 다른 컴퓨터면 chatId와 projectId는 그 컴퓨터에서의 번호다.
export interface BrowserPlace { nodeId: string | null; name: string | null; chatId: number; projectId: number }

// 부탁받은 자리가 없다는 답. 자리를 다시 만들고 한 번만 다시 부탁한다.
export const NO_SEAT = 410;
// 부탁 하나에 쓰는 시간을 모두 합친 한도. 에이전트의 도구가 기다리는 시간(165초)보다 짧다. 켜는 쪽도 이 시간이 지나면 끊긴 것으로 본다.
export const SEAT_REQUEST_MS = 150_000;

// 부탁한 채팅의 자동 허용. turn은 읽은 차례로, 늦게 온 앞의 값이 뒤의 값을 덮지 못하게 한다.
export interface BrowserAllowance { turn: number; auto: boolean; sites: boolean }
