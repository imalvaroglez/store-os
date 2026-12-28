import type { ReactNode } from "react";

// #971: compose related fields side by side when the container fits them.
// One column on narrow screens; N equal columns from the `sm` breakpoint.
// DOM order is preserved, so reading order and tab order stay intact.
export function FormRow({ children, cols = 2, className = "" }: { children: ReactNode; cols?: 2 | 3; className?: string }) {
  const colsClass = cols === 3 ? "sm:grid-cols-3" : "sm:grid-cols-2";
  return <div className={`grid grid-cols-1 ${colsClass} gap-4 ${className}`}>{children}</div>;
}
