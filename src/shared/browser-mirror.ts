// 원격 페이지를 보는 기기에서 직접 그리기(#376). 서버의 기록기와 화면이 함께 쓰는 형식.
// 사건이 아니라 결과를 보낸다. 바뀐 부모마다 자식의 마지막 순서를 보내므로 중간 과정을 순서대로 되풀이할 필요가 없다.

// 그림과 글꼴의 주소 자리에 적는 표시. 뒤의 번호를 화면이 WAM의 주소로 바꾼다. 원래 주소는 화면에 보내지 않는다.
export const ASSET_MARK = "wam-asset:";
export const ASSET_PATTERN = /wam-asset:(\d+)/g;
// 보이지 않는 요소(스크립트, 메타)의 자리. 순서를 세는 스타일이 어긋나지 않게 자리만 남긴다.
export const BLANK_TAG = "wam-blank";

// 속성으로 나타나지 않는 요소의 상태
export interface MirrorState {
  // 입력칸의 값, 여기까지 반영한 고침의 번호, 켜짐, 고른 항목. 비밀번호 칸이면 값도 길이도 보내지 않고, 화면이 쓴 것이 아닌 다른 까닭으로 값이 바뀐 횟수(secret)만 보낸다.
  value?: string; edit?: number; secret?: number;
  checked?: boolean; mixed?: boolean; selected?: number[];
  // 안쪽 칸이 굴러간 위치
  scroll?: [number, number];
  // 이 요소의 스타일시트 번호. 0이면 꺼진 것이다.
  css?: number;
  // 그림의 주소, 크기, 배율
  image?: [src: string, width: number, height: number, density: number];
  // 옮겨 그릴 수 없는 곳(동영상, 캔버스, 다른 사이트의 틀). 크기와 자리를 스타일로 준다.
  hole?: ["live" | "frame", string];
  open?: "modal" | "popover" | "";
}

export interface MirrorElement {
  id: number; tag: string; space?: "svg" | "math";
  attrs?: Record<string, string>; kids?: MirrorNode[]; shadow?: { id: number; kids: MirrorNode[] }; state?: MirrorState;
}
// 숫자는 이미 보낸 것, 짝은 글이다.
export type MirrorNode = number | [id: number, text: string] | MirrorElement;

export interface MirrorBatch {
  // 처음부터 담은 모습. run은 기록기의 이름이고, 같으면 요소의 번호도 이어지므로 화면은 그리던 문서를 그대로 고쳐 쓴다.
  full?: MirrorElement; run?: string; quirks?: boolean;
  // 문서의 폭과 보이는 높이, 화면에 줄여 보이는 배율, 스크롤 막대까지 더한 폭
  size?: [width: number, height: number, zoom: number, outer: number];
  // 스타일시트의 at번째 규칙부터 drop개를 빼고 rules를 넣는다. 남은 규칙이 없으면 버린 것이다.
  sheets?: Array<[id: number, at: number, drop: number, rules: string[]]>;
  // 문서(0)나 그림자 뿌리마다 덧붙인 스타일시트
  adopted?: Array<[root: number, sheets: number[]]>;
  // 이미 보낸 요소에 나중에 붙은 그림자
  shadows?: Array<[host: number, shadow: { id: number; kids: MirrorNode[] }]>;
  kids?: Array<[parent: number, kids: MirrorNode[]]>;
  texts?: Array<[id: number, text: string]>;
  attrs?: Array<[id: number, attrs: Record<string, string | null>]>;
  states?: Array<[id: number, state: MirrorState]>;
  // 새로 나온 자원. 기록기는 주소를 주고, 서버가 화면에 줄 이름으로 바꾼다.
  assets?: Array<[number: number, name: string]>;
  scroll?: [number, number];
  // 초점이 있는 요소. rich는 화면이 그대로 옮기지 못하는 편집기나 안쪽 틀이라 따로 글을 받아야 한다.
  focus?: [id: number, kind: "field" | "rich" | ""];
  // 구멍의 자리. top이 문서 기준이면 fixed가 0이다. moving은 재생 중인 동영상이나 바뀌고 있는 캔버스이고, turn은 내용이 바뀔 때마다 는다.
  holes?: Array<[id: number, left: number, top: number, width: number, height: number, fixed: 0 | 1, moving: 0 | 1, turn: number]>;
  // 문서 전체의 높이. 옮겨 그린 것이 크게 어긋났는지 본다.
  tall?: number;
  // 옮겨 그리지 않는 편이 나은 화면인지. cover는 구멍이 화면을 거의 다 덮은 것, failed는 읽지 못한 것이다.
  off?: "cover" | "failed" | "";
}

// 구멍만 잘라 찍은 한 장. holes는 구멍마다 그림의 왼쪽 위가 구멍의 왼쪽 위에서 떨어진 거리이고, 찍지 못했으면 비어 있다. data가 null이면 앞서 보낸 것과 같다.
export interface MirrorShot { page: string; data: string | null; width: number; height: number; holes: Array<[id: number, x: number, y: number]> }

// 화면이 받는 조각. 화면은 조각마다 답하고, 답한 만큼 다음 조각이 온다. text는 묶음(MirrorBatch)이나 한 장(MirrorShot)의 JSON이고, zip이면 압축한 것이다.
// id는 묶음마다 1씩 늘고, 건너뛰었으면 처음부터 다시 받아야 한다. 긴 묶음은 같은 id로 나누어 오며 more면 뒤가 더 있다.
export interface MirrorPiece { id: number; kind: "batch" | "shot"; page: string; text: string; zip?: true; more?: true }
