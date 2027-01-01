import { useLayoutEffect, useRef, useState } from "react";

// 답한 자리에 다음 승인 카드가 바로 떴는지. 두 번 눌러 읽지 않은 요청까지 허용하지 않게, 터미널·브라우저·휴대폰의 카드가 이 값으로 단추를 잠시 막는다(#363).
export function useFreshCard(id: string | undefined): boolean {
  const [fresh, setFresh] = useState(false); const gone = useRef(0);
  useLayoutEffect(() => {
    // 앞 카드가 사라진 바로 뒤인지 본다. 답하면 카드가 한 번 사라졌다가 다음 것이 뜨기도 한다.
    if (!id) return undefined;
    const next = Date.now() - gone.current < 700; setFresh(next);
    const timer = next ? window.setTimeout(() => setFresh(false), 700) : 0; return () => { gone.current = Date.now(); window.clearTimeout(timer); };
  }, [id]);
  return fresh;
}
