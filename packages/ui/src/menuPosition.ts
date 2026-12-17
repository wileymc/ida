export interface MenuAnchorRect {
  top: number;
  right: number;
  left: number;
}

export interface SubmenuPosition {
  top: number;
  left: number;
  maxHeight: number;
  side: "left" | "right";
}

interface SubmenuPositionOptions {
  width: number;
  preferredMaxHeight: number;
  viewportWidth: number;
  viewportBottom: number;
  viewportPadding: number;
}

export function getSubmenuPosition(
  anchor: MenuAnchorRect,
  {
    width,
    preferredMaxHeight,
    viewportWidth,
    viewportBottom,
    viewportPadding,
  }: SubmenuPositionOptions,
): SubmenuPosition {
  const availableHeight = Math.max(
    120,
    viewportBottom - viewportPadding * 2,
  );
  const maxHeight = Math.min(preferredMaxHeight, availableHeight);
  const fitsRight = anchor.right + width - 1 <= viewportWidth - viewportPadding;
  const side: SubmenuPosition["side"] = fitsRight ? "right" : "left";
  const left =
    side === "right"
      ? anchor.right - 1
      : Math.max(viewportPadding, anchor.left - width + 1);
  const top = Math.min(
    Math.max(viewportPadding, anchor.top),
    Math.max(viewportPadding, viewportBottom - viewportPadding - maxHeight),
  );

  return { top, left, maxHeight, side };
}
