import { useEffect, useRef, useState } from "react";
import { formatNumber, t } from "../lib/i18n";

// 아직 불러오지 않은 채팅이 있으면 목록 끝에 보여준다. 화면에 들어오면 저절로 이어서 불러온다(#199).
export function MoreChats({ remaining, load }: { remaining: number; load: () => Promise<void> }): React.ReactElement | null {
  const [loading, setLoading] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const loadingRef = useRef(false);
  const more = async (): Promise<void> => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    try { await load(); } catch { /* 연결이 끊겼으면 버튼으로 다시 시도한다. */ } finally { loadingRef.current = false; setLoading(false); }
  };
  const moreRef = useRef(more);
  moreRef.current = more;
  // 불러온 뒤에도 버튼이 여전히 화면 안이면 이어서 불러오도록 남은 수가 바뀔 때마다 다시 지켜본다.
  useEffect(() => {
    if (!button.current || !remaining) return;
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) void moreRef.current(); });
    observer.observe(button.current);
    return () => observer.disconnect();
  }, [remaining]);
  if (!remaining) return null;
  return <button type="button" ref={button} className="chat-group-more" disabled={loading} onClick={() => void more()}>{loading ? t("불러오는 중…") : t("이전 채팅 {count}개 더 보기", { count: formatNumber(remaining) })}</button>;
}
