// 와이파이와 이동통신을 오가거나(true) 끊겼던 회선이 돌아왔을 때(false) 알린다(#378). 휴대폰은 옛 회선의 연결이 죽은 것을 한참 뒤에야 알려 준다.
// 회선의 종류를 알려 주지 않는 브라우저(PC, iOS)에서는 다시 온라인이 된 때만 알 수 있다.
export function watchNetwork(changed: (switched: boolean) => void): () => void {
  const link = (navigator as Navigator & { connection?: EventTarget & { type?: string } }).connection;
  let last = link?.type;
  // 속도 추정이 바뀔 때도 change가 오므로 종류가 달라진 때만 본다.
  const check = (): void => {
    const type = link?.type;
    if (!type || type === "none" || type === "unknown" || type === last) return;
    const known = last && last !== "none" && last !== "unknown";
    last = type;
    if (known) changed(true);
  };
  const online = (): void => changed(false);
  link?.addEventListener?.("change", check);
  window.addEventListener("online", online);
  return () => { link?.removeEventListener?.("change", check); window.removeEventListener("online", online); };
}
