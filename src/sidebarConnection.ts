import type { KeyboardEvent, MouseEvent } from "react";

export function sidebarConnection(label: string, connect: () => void) {
  return {
    title: label + " · 双击或按 Enter 连接",
    tabIndex: 0,
    onDoubleClick: () => connect(),
    // Native buttons emit a click with detail 0 for keyboard activation.
    onClick: (event: MouseEvent<HTMLElement>) => {
      if (event.detail === 0 && event.target === event.currentTarget) connect();
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.target !== event.currentTarget || event.key !== "Enter") return;
      event.preventDefault();
      if (!event.repeat) connect();
    },
  };
}

export function sidebarDelete(event: KeyboardEvent<HTMLElement>, confirm: () => void) {
  if (event.key !== "Delete" || event.target !== event.currentTarget || event.repeat ||
      event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  event.stopPropagation();
  confirm();
}
