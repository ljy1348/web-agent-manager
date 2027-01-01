import { ApiError } from "../api";
import { t } from "./i18n";

interface SaveOptions<T, Base> {
  // 묻는 창에 보일 파일 이름
  name: string;
  // 파일을 연 때의 시각. 알려 주지 않는 이전 버전의 서버면 undefined다.
  base: Base;
  put(expected: Base): Promise<T>;
  // 그 사이 바뀐 파일의 지금 시각을 읽는다.
  readBase(): Promise<Base>;
  // 쓰던 글을 남겨 둔 채 다른 파일로 옮겼는지. 그러면 다시 열 때 알리므로 묻지 않는다(#308). 글을 남기지 않는 화면은 늘 거짓이다.
  draftKept(): boolean;
}

// 파일을 연 뒤 다른 곳에서 고쳤으면(409) 덮어쓸지 묻고 저장한다. 저장하지 않기로 하면 null이다. 파일 화면과 지침 화면이 함께 쓴다(#398).
export async function saveUnlessChanged<T, Base>({ name, base, put, readBase, draftKept }: SaveOptions<T, Base>): Promise<T | null> {
  let expected = base;
  for (;;) {
    try {
      return await put(expected);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) throw error;
      if (draftKept()) return null;
      // 지금 있는 버전만 덮어쓰도록 확인한다. 묻는 사이 또 바뀌면 다시 묻는다.
      const current = await readBase();
      if (draftKept() || !window.confirm(`${t("편집하는 사이 에이전트나 다른 곳에서 이 파일을 고쳤습니다. 내 편집으로 덮어쓸까요?")}\n${name}`)) return null;
      expected = current;
    }
  }
}
