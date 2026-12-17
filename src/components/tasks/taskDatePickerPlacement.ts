export interface TaskDatePickerTriggerRect {
  top: number;
  bottom: number;
  left: number;
}

export interface TaskDatePickerViewport {
  width: number;
  height: number;
}

export interface TaskDatePickerPopoverStyle {
  position: "fixed";
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
  zIndex: number;
}

export interface TaskDatePickerPopoverPlacement {
  openAbove: boolean;
  style: TaskDatePickerPopoverStyle;
}

export function getTaskDatePickerPopoverPlacement(
  triggerRect: TaskDatePickerTriggerRect,
  viewport: TaskDatePickerViewport,
): TaskDatePickerPopoverPlacement {
  const viewportPadding = 20;
  const gap = 8;
  const estimatedPopoverHeight = 420;
  const width = Math.min(340, viewport.width - viewportPadding * 2);
  const spaceBelow = viewport.height - triggerRect.bottom;
  const spaceAbove = triggerRect.top;
  const shouldOpenAbove =
    spaceBelow < estimatedPopoverHeight && spaceAbove > spaceBelow;
  const maxHeight = Math.max(
    220,
    shouldOpenAbove
      ? spaceAbove - viewportPadding - gap
      : spaceBelow - viewportPadding - gap,
  );

  const unclampedLeft = triggerRect.left;
  const left = Math.min(
    Math.max(unclampedLeft, viewportPadding),
    Math.max(viewportPadding, viewport.width - width - viewportPadding),
  );
  const top = Math.max(viewportPadding, triggerRect.bottom + gap);
  const bottom = Math.max(
    viewportPadding,
    viewport.height - triggerRect.top + gap,
  );

  return {
    openAbove: shouldOpenAbove,
    style: shouldOpenAbove
      ? {
          position: "fixed",
          bottom,
          left,
          width,
          maxHeight,
          zIndex: 2147483647,
        }
      : {
          position: "fixed",
          top,
          left,
          width,
          maxHeight,
          zIndex: 2147483647,
        },
  };
}
