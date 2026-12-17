export { getSubmenuPosition } from "../../../packages/ui/src/menuPosition";
export type { MenuAnchorRect, SubmenuPosition } from "../../../packages/ui/src/menuPosition";

/** Estimate placement before a menu with single-line rows has mounted. */
export function estimateMenuHeight(rowCount: number, dividerCount = 0) {
  const style = window.getComputedStyle(document.documentElement);
  const rowHeight = Number.parseFloat(style.getPropertyValue("--menu-item-min-height")) || 28;
  const padding = Number.parseFloat(style.getPropertyValue("--menu-padding")) || 4;
  const dividerHeight = 1 + 2 * padding;
  return rowCount * rowHeight + 2 * padding + 2 + dividerCount * dividerHeight;
}
