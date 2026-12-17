import type { ReactNode } from "react";
export function WorkspaceFrame({ children, borderless = false }: { children: ReactNode; borderless?: boolean }) {
 return <div className={`workspace-container ${borderless ? "workspace-container--borderless" : ""}`}>{children}</div>;
}
