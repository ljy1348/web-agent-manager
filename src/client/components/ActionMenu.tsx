import React, { useEffect, useRef, useState } from "react";

interface ActionMenuProps {
  label: string;
  trigger: React.ReactNode;
  className?: string;
  align?: "left" | "right";
  children: React.ReactNode;
}

// 버튼을 눌러 여는 작은 메뉴. 항목을 고르거나 바깥을 누르거나 Esc를 누르면 닫힌다.
export function ActionMenu({ label, trigger, className = "", align = "right", children }: ActionMenuProps): React.ReactElement {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent): void => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent): void => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [open]);
  return <div className={`action-menu ${className}`.trim()} ref={root}>
    <button type="button" className="action-menu-trigger" aria-label={label} title={label} aria-expanded={open} onClick={() => setOpen((value) => !value)}>{trigger}</button>
    {open && <div className={`action-menu-panel ${align}`} onClick={(event) => { if ((event.target as HTMLElement).closest("button")) setOpen(false); }}>{children}</div>}
  </div>;
}
