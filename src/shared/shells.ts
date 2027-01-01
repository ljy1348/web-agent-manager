// 채팅 옆 터미널(#313)을 화면과 서버가 함께 쓰는 형식.
export interface ShellInfo {
  id: string;
  // 채팅 안에서 붙는 번호. 사용자와 에이전트가 이 번호로 부른다.
  number: number;
  cwd: string;
  // 지금 돌고 있는 명령. 셸이 입력을 기다리는 중이면 비어 있고, 알 수 없으면 null이다.
  command: string | null;
  // tmux 없이 직접 띄운 터미널은 지난 출력을 화면 쪽에 쌓아 본다.
  direct: boolean;
}

// 연결된 컴퓨터에서 지금 하고 있는 일. other는 기기 시험처럼 이름을 알 수 없는 일이다(#463).
export interface ComputerWork { kind: "chat" | "command" | "other"; name: string }

export interface ShellApproval {
  id: string;
  chatId: number;
  number: number;
  command: string | null;
  // 키 누르기, 글만 넣기, 넣고 실행하기는 결과가 달라 글과 따로 보여준다.
  kind: "key" | "text" | "run";
  // 에이전트가 넣으려는 글 또는 키
  input: string;
  // 연결된 다른 컴퓨터에서 실행할 명령이면 그 컴퓨터의 이름(#338)
  computer?: string;
  // 그 컴퓨터에서 실행할 프로젝트, 폴더, 채팅
  place?: string;
  // 명령이 아니라 그 컴퓨터의 WAM 업데이트면 그 내용. input에는 바뀌는 버전이 있다(#463).
  update?: { source: "official" | "preview" | "local"; stopsChats: boolean; working: ComputerWork[] };
}

export interface ShellState { chatId: number; shells: ShellInfo[]; approval: ShellApproval | null }

export const SHELL_MIN_COLS = 20;
export const SHELL_MAX_COLS = 400;
export const SHELL_MIN_ROWS = 5;
export const SHELL_MAX_ROWS = 200;
