import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  closestCenter,
  DndContext,
  DragOverlay,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  defaultDropAnimationSideEffects,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import { CSS } from "@dnd-kit/utilities";

const easing = "cubic-bezier(0.2, 0, 0, 1)";

function useReducedMotion() {
  const [reduced, setReduced] = useState(
    () =>
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false,
  );
  useEffect(() => {
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!media) return;
    const update = () => setReduced(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return reduced;
}

export function SortableTaskList({
  items,
  enabled,
  onReorder,
  renderOverlay,
  children,
}: {
  items: string[];
  enabled: boolean;
  onReorder: (
    taskId: string,
    targetId: string,
    placement: "before" | "after",
  ) => void;
  renderOverlay: (taskId: string) => ReactNode;
  children: ReactNode;
}) {
  const [active, setActive] = useState<{
    id: string;
    className: string;
  } | null>(null);
  const reducedMotion = useReducedMotion();
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    // A short hold lets touch users still scroll naturally from anywhere in a row.
    useSensor(TouchSensor, {
      activationConstraint: { delay: 220, tolerance: 6 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      keyboardCodes: {
        start: ["Space"],
        cancel: ["Escape"],
        end: ["Space", "Enter", "Tab"],
      },
    }),
  );
  useEffect(() => {
    if (!active) return;
    const previous = document.body.style.cursor;
    document.body.style.cursor = "grabbing";
    return () => {
      document.body.style.cursor = previous;
    };
  }, [active]);

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[restrictToVerticalAxis]}
      accessibility={{
        screenReaderInstructions: {
          draggable:
            "Press Space to pick up a task, use the arrow keys to move it, and press Space to drop. Press Escape to cancel. You can also use Alt plus Up or Down to reorder a focused row.",
        },
      }}
      onDragStart={({ active }) => {
        setActive({
          id: String(active.id),
          className: active.data.current?.className ?? "todo-task-row",
        });
      }}
      onDragCancel={() => setActive(null)}
      onDragEnd={({ active, over }) => {
        setActive(null);
        if (!enabled || !over || active.id === over.id) return;
        const from = items.indexOf(String(active.id));
        const to = items.indexOf(String(over.id));
        if (from < 0 || to < 0) return;
        onReorder(
          String(active.id),
          String(over.id),
          from < to ? "after" : "before",
        );
      }}
    >
      <SortableContext
        items={items}
        strategy={verticalListSortingStrategy}
        disabled={!enabled}
      >
        {children}
      </SortableContext>
      {createPortal(
        <DragOverlay
          dropAnimation={
            reducedMotion
              ? null
              : {
                  duration: 220,
                  easing,
                  sideEffects: defaultDropAnimationSideEffects({
                    styles: { active: { opacity: "0" } },
                  }),
                }
          }
          className="todo-drag-overlay"
        >
          {active ? (
            <div
              className={`${active.className} todo-task-row--overlay`}
              style={{ height: "100%" }}
              aria-hidden="true"
              ref={(node) => node?.setAttribute("inert", "")}
            >
              {renderOverlay(active.id)}
            </div>
          ) : null}
        </DragOverlay>,
        document.body,
      )}
    </DndContext>
  );
}

export function SortableTaskRow({
  id,
  enabled,
  start,
  size,
  index,
  measureElement,
  className,
  title,
  onOpen,
  onMove,
  children,
}: {
  id: string;
  enabled: boolean;
  start: number;
  size: number;
  index: number;
  measureElement?: (element: HTMLDivElement | null) => void;
  className: string;
  title: string;
  onOpen: () => void;
  onMove: (direction: -1 | 1) => void;
  children: ReactNode;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id,
    disabled: !enabled,
    data: { className },
    transition: { duration: 220, easing },
  });
  const isControl = (target: EventTarget | null, row: HTMLElement) => {
    if (!(target instanceof Element)) return false;
    const control = target.closest(
      "button, input, a, select, textarea, [role='button'], [contenteditable='true']",
    );
    return Boolean(control && control !== row);
  };

  return (
    // Keep virtualization's positioning separate from the animated sort transform.
    <div
      ref={measureElement}
      data-index={index}
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        height: size,
        transform: `translateY(${start}px)`,
      }}
    >
      <div
        ref={setNodeRef}
        {...attributes}
        className={`${className} ${enabled ? "todo-task-row--sortable" : ""} ${isDragging ? "is-dragging" : ""}`}
        style={{
          height: "100%",
          transform: CSS.Transform.toString(transform),
          transition,
        }}
        aria-label={`Open task ${title}`}
        aria-disabled={undefined}
        aria-describedby={enabled ? attributes["aria-describedby"] : undefined}
        aria-roledescription={enabled ? "sortable task" : undefined}
        title={enabled ? "Drag to reorder · Alt + ↑/↓ to move" : undefined}
        onMouseDown={(event) => {
          if (!isControl(event.target, event.currentTarget))
            listeners?.onMouseDown?.(event);
        }}
        onTouchStart={(event) => {
          if (!isControl(event.target, event.currentTarget))
            listeners?.onTouchStart?.(event);
        }}
        onClick={() => {
          if (!isDragging) onOpen();
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (
            enabled &&
            event.altKey &&
            (event.key === "ArrowUp" || event.key === "ArrowDown")
          ) {
            event.preventDefault();
            event.stopPropagation();
            onMove(event.key === "ArrowUp" ? -1 : 1);
          } else if (event.key === "Enter" && !isDragging) {
            event.preventDefault();
            onOpen();
          } else {
            listeners?.onKeyDown?.(event);
          }
        }}
      >
        {children}
      </div>
    </div>
  );
}
