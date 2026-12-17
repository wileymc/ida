import { useLayoutEffect, useRef } from "react";

const BOTTOM_TOLERANCE_PX = 2;

interface CommentReveal {
  viewport: HTMLElement;
  scrollTop: number;
  listHeight: number;
}

export function useSubmittedCommentReveal(commentCount: number) {
  const composerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const pending = useRef<CommentReveal | null>(null);

  function reset() {
    pending.current = null;
  }

  function prepare() {
    reset();
    // The wide layout scrolls the activity column. The narrow layout scrolls the panel.
    let viewport = composerRef.current?.parentElement;
    while (viewport && !/^(auto|scroll)$/.test(getComputedStyle(viewport).overflowY)) {
      viewport = viewport.parentElement;
    }
    if (!viewport || viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop > BOTTOM_TOLERANCE_PX) return;
    pending.current = {
      viewport,
      scrollTop: viewport.scrollTop,
      listHeight: listRef.current?.getBoundingClientRect().height ?? 0,
    };
  }

  useLayoutEffect(() => {
    const snapshot = pending.current;
    const list = listRef.current;
    if (!snapshot || !list) return;
    pending.current = null;
    const { viewport, listHeight } = snapshot;
    if (viewport.scrollTop < snapshot.scrollTop - BOTTOM_TOLERANCE_PX) return;

    const height = list.getBoundingClientRect().height;
    if (height <= listHeight) return;

    // Animate the list so replacing the optimistic comment ID keeps the reveal in flight.
    const animate = typeof list.animate === "function" &&
      !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const animation = animate
      ? list.animate(
          [{ height: `${listHeight}px`, overflow: "clip" }, { height: `${height}px`, overflow: "clip" }],
          { duration: 200, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        )
      : null;

    let pinnedTop = viewport.scrollTop;
    const pin = () => {
      if (viewport.scrollTop < pinnedTop - BOTTOM_TOLERANCE_PX) {
        finish();
        return;
      }
      viewport.scrollTop = viewport.scrollHeight;
      pinnedTop = viewport.scrollTop;
    };
    const observer = new ResizeObserver(pin);
    const finish = () => {
      observer.disconnect();
      animation?.cancel();
      list.removeEventListener("load", finishWhenReady, true);
      list.removeEventListener("error", finishWhenReady, true);
    };
    const finishWhenReady = () => {
      if (animation && animation.playState !== "finished") return;
      // Attached images can acquire their natural height after the entrance finishes.
      if (Array.from(list.querySelectorAll("img")).some((image) => !image.complete)) return;
      pin();
      finish();
    };

    observer.observe(list);
    list.addEventListener("load", finishWhenReady, true);
    list.addEventListener("error", finishWhenReady, true);
    if (animation) animation.onfinish = finishWhenReady;
    pin();
    finishWhenReady();
    return finish;
  }, [commentCount]);

  return { composerRef, listRef, prepare, reset };
}
