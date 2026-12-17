import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { createPortal } from "react-dom";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { invoke } from "../../lib/platform";
import type { UserInfo } from "../../types";

const CHANNEL_PREFIX = "ida.lexical.presence.v1";
const HEARTBEAT_MS = 1200;
const STALE_MS = 7000;
const FALLBACK_LINE_HEIGHT_RATIO = 1.2;
const MIN_CURSOR_HEIGHT = 16;

type CursorSnapshot = {
  index: number;
  collapsed: boolean;
};

type PresenceIdentity = {
  email: string;
  name: string;
  picture?: string | null;
};

type PresenceMessage = {
  kind: "presence";
  peerId: string;
  ts: number;
  user: PresenceIdentity;
  cursor: CursorSnapshot | null;
};

type LeaveMessage = {
  kind: "leave";
  peerId: string;
  ts: number;
};

type CollaborationMessage = PresenceMessage | LeaveMessage;

type RemotePresence = {
  peerId: string;
  ts: number;
  user: PresenceIdentity;
  cursor: CursorSnapshot | null;
};

type RenderedCursor = {
  peerId: string;
  name: string;
  color: string;
  top: number;
  left: number;
  height: number;
  labelPlacement: "above" | "below";
};

type RenderedPresenceChip = {
  peerId: string;
  name: string;
  color: string;
};

function sanitizePresenceKey(value: string): string {
  return value.trim().replace(/\s+/g, "_").slice(0, 256);
}

function toDisplayName(identity: PresenceIdentity): string {
  const trimmed = identity.name.trim();
  if (trimmed.length > 0) {
    return trimmed;
  }
  const email = identity.email.trim();
  if (email.length > 0) {
    return email;
  }
  return "Collaborator";
}

function createColor(seed: string): string {
  const palette = [
    "#f97316",
    "#22c55e",
    "#06b6d4",
    "#3b82f6",
    "#6366f1",
    "#e11d48",
    "#a855f7",
    "#14b8a6",
  ];
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  }
  return palette[Math.abs(hash) % palette.length] ?? "#3b82f6";
}

function sameCursor(a: CursorSnapshot | null, b: CursorSnapshot | null): boolean {
  if (!a && !b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return a.index === b.index && a.collapsed === b.collapsed;
}

function readCursorSnapshotFromDom(rootElement: HTMLElement): CursorSnapshot | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) {
    return null;
  }

  const range = selection.getRangeAt(0);
  if (!rootElement.contains(range.startContainer)) {
    return null;
  }

  try {
    const prefix = document.createRange();
    prefix.selectNodeContents(rootElement);
    prefix.setEnd(range.startContainer, range.startOffset);
    const index = Math.max(0, prefix.toString().length);
    return { index, collapsed: range.collapsed };
  } catch {
    return null;
  }
}

function createRangeForTextOffset(rootElement: HTMLElement, offset: number): Range | null {
  const safeOffset = Math.max(0, Math.floor(offset));
  const walker = document.createTreeWalker(rootElement, NodeFilter.SHOW_TEXT);
  let remaining = safeOffset;
  let lastText: Text | null = null;

  while (walker.nextNode()) {
    const textNode = walker.currentNode as Text;
    const length = textNode.textContent?.length ?? 0;
    lastText = textNode;

    if (remaining <= length) {
      const range = document.createRange();
      range.setStart(textNode, remaining);
      range.setEnd(textNode, remaining);
      return range;
    }

    remaining -= length;
  }

  if (lastText) {
    const length = lastText.textContent?.length ?? 0;
    const range = document.createRange();
    range.setStart(lastText, length);
    range.setEnd(lastText, length);
    return range;
  }

  if (rootElement.childNodes.length > 0) {
    const range = document.createRange();
    range.selectNodeContents(rootElement);
    range.collapse(true);
    return range;
  }

  return null;
}

function parseCssPixels(value: string): number | null {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function getRangeElement(range: Range, rootElement: HTMLElement): HTMLElement {
  const container = range.startContainer;
  if (container.nodeType === Node.TEXT_NODE) {
    return container.parentElement ?? rootElement;
  }

  if (container instanceof HTMLElement) {
    return container;
  }

  return rootElement;
}

function getCursorLineHeight(range: Range, rootElement: HTMLElement): number {
  const element = getRangeElement(range, rootElement);
  const style = window.getComputedStyle(element);
  const lineHeight = parseCssPixels(style.lineHeight);

  if (lineHeight !== null) {
    return lineHeight;
  }

  const fontSize = parseCssPixels(style.fontSize);
  if (fontSize !== null) {
    return fontSize * FALLBACK_LINE_HEIGHT_RATIO;
  }

  const rootStyle = window.getComputedStyle(rootElement);
  const rootLineHeight = parseCssPixels(rootStyle.lineHeight);
  if (rootLineHeight !== null) {
    return rootLineHeight;
  }

  const rootFontSize = parseCssPixels(rootStyle.fontSize);
  return (rootFontSize ?? MIN_CURSOR_HEIGHT) * FALLBACK_LINE_HEIGHT_RATIO;
}

export function EditorCollaborationPresencePlugin({
  presenceKey,
}: {
  presenceKey?: string | null;
}) {
  const [editor] = useLexicalComposerContext();
  const [remoteByPeerId, setRemoteByPeerId] = useState<Record<string, RemotePresence>>({});
  const [renderedCursors, setRenderedCursors] = useState<RenderedCursor[]>([]);
  const [overlayHost, setOverlayHost] = useState<HTMLElement | null>(null);

  const peerId = useMemo(() => {
    if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
      return crypto.randomUUID();
    }
    return `peer-${Math.random().toString(36).slice(2)}`;
  }, []);

  const normalizedKey = useMemo(() => {
    if (!presenceKey) {
      return null;
    }
    const sanitized = sanitizePresenceKey(presenceKey);
    return sanitized.length > 0 ? sanitized : null;
  }, [presenceKey]);

  const identityRef = useRef<PresenceIdentity>({
    email: "unknown@local",
    name: "You",
    picture: null,
  });
  const cursorRef = useRef<CursorSnapshot | null>(null);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    let disposed = false;
    invoke<UserInfo | null>("get_user_info")
      .then((info) => {
        if (disposed || !info) {
          return;
        }
        identityRef.current = {
          email: info.email || "unknown@local",
          name: info.name || info.email || "You",
          picture: info.picture ?? null,
        };
      })
      .catch(() => {
        // Keep fallback identity for offline or anonymous sessions.
      });

    return () => {
      disposed = true;
    };
  }, []);

  const postPresence = useCallback(() => {
    if (!normalizedKey || !channelRef.current) {
      return;
    }
    const payload: PresenceMessage = {
      kind: "presence",
      peerId,
      ts: Date.now(),
      user: identityRef.current,
      cursor: cursorRef.current,
    };
    channelRef.current.postMessage(payload);
  }, [normalizedKey, peerId]);

  useEffect(() => {
    if (!normalizedKey || typeof BroadcastChannel === "undefined") {
      setRemoteByPeerId({});
      return;
    }

    const channel = new BroadcastChannel(`${CHANNEL_PREFIX}:${normalizedKey}`);
    channelRef.current = channel;
    setRemoteByPeerId({});

    const onMessage = (event: MessageEvent<CollaborationMessage>) => {
      const message = event.data;
      if (!message || message.peerId === peerId) {
        return;
      }

      if (message.kind === "leave") {
        setRemoteByPeerId((prev) => {
          if (!prev[message.peerId]) {
            return prev;
          }
          const next = { ...prev };
          delete next[message.peerId];
          return next;
        });
        return;
      }

      setRemoteByPeerId((prev) => ({
        ...prev,
        [message.peerId]: {
          peerId: message.peerId,
          ts: message.ts,
          user: message.user,
          cursor: message.cursor,
        },
      }));
    };

    channel.addEventListener("message", onMessage);
    postPresence();

    const heartbeat = window.setInterval(() => {
      postPresence();
    }, HEARTBEAT_MS);

    const prune = window.setInterval(() => {
      const cutoff = Date.now() - STALE_MS;
      setRemoteByPeerId((prev) => {
        let changed = false;
        const next: Record<string, RemotePresence> = {};
        Object.entries(prev).forEach(([key, value]) => {
          if (value.ts >= cutoff) {
            next[key] = value;
          } else {
            changed = true;
          }
        });
        return changed ? next : prev;
      });
    }, 2000);

    return () => {
      const leave: LeaveMessage = { kind: "leave", peerId, ts: Date.now() };
      channel.postMessage(leave);
      channel.removeEventListener("message", onMessage);
      window.clearInterval(heartbeat);
      window.clearInterval(prune);
      channel.close();
      if (channelRef.current === channel) {
        channelRef.current = null;
      }
    };
  }, [normalizedKey, peerId, postPresence]);

  useEffect(() => {
    if (!normalizedKey) {
      return;
    }

    const updateCursorSnapshot = () => {
      const rootElement = editor.getRootElement();
      if (!rootElement) {
        return;
      }

      const nextCursor = readCursorSnapshotFromDom(rootElement);
      if (sameCursor(cursorRef.current, nextCursor)) {
        return;
      }

      cursorRef.current = nextCursor;
      postPresence();
    };

    const unregisterUpdate = editor.registerUpdateListener(() => {
      updateCursorSnapshot();
    });

    const onSelectionChange = () => {
      updateCursorSnapshot();
    };
    document.addEventListener("selectionchange", onSelectionChange);

    return () => {
      unregisterUpdate();
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [editor, normalizedKey, postPresence]);

  const scheduleRecompute = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const rootElement = editor.getRootElement();
      if (!rootElement || !overlayHost) {
        setRenderedCursors([]);
        return;
      }

      const rootRect = rootElement.getBoundingClientRect();
      const peers = Object.values(remoteByPeerId);

      const next = peers
        .map((peer) => {
          if (!peer.cursor) {
            return null;
          }

          const cursor = peer.cursor;
          const range = createRangeForTextOffset(rootElement, cursor.index);
          if (!range) {
            return null;
          }

          let rect = range.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0 && range.startContainer.nodeType === Node.TEXT_NODE) {
            const textNode = range.startContainer as Text;
            const maxOffset = textNode.textContent?.length ?? 0;
            const currentOffset = range.startOffset;

            if (currentOffset < maxOffset) {
              const forwardRange = document.createRange();
              forwardRange.setStart(textNode, currentOffset);
              forwardRange.setEnd(textNode, currentOffset + 1);
              const forwardRect = forwardRange.getBoundingClientRect();
              if (forwardRect.width !== 0 || forwardRect.height !== 0) {
                rect = new DOMRect(forwardRect.left, forwardRect.top, 0, forwardRect.height);
              }
            } else if (currentOffset > 0) {
              const backwardRange = document.createRange();
              backwardRange.setStart(textNode, currentOffset - 1);
              backwardRange.setEnd(textNode, currentOffset);
              const backwardRect = backwardRange.getBoundingClientRect();
              if (backwardRect.width !== 0 || backwardRect.height !== 0) {
                rect = new DOMRect(backwardRect.right, backwardRect.top, 0, backwardRect.height);
              }
            }
          }

          if (rect.width === 0 && rect.height === 0) {
            return null;
          }

          if (!rect) {
            return null;
          }

          const isOutsideViewport =
            rect.bottom < rootRect.top ||
            rect.top > rootRect.bottom ||
            rect.right < rootRect.left ||
            rect.left > rootRect.right;
          if (isOutsideViewport) {
            return null;
          }

          const height = Math.max(getCursorLineHeight(range, rootElement), MIN_CURSOR_HEIGHT);
          const top = rect.top - rootRect.top + (rect.height - height) / 2;
          const left = rect.left - rootRect.left;
          const labelPlacement: "above" | "below" = top <= 22 ? "below" : "above";

          return {
            peerId: peer.peerId,
            name: toDisplayName(peer.user),
            color: createColor(`${peer.user.email}:${peer.peerId}`),
            top,
            left,
            height,
            labelPlacement,
          } as RenderedCursor;
        })
        .filter((value): value is RenderedCursor => value !== null);

      setRenderedCursors(next);
    });
  }, [editor, remoteByPeerId, overlayHost]);

  useEffect(() => {
    scheduleRecompute();
  }, [scheduleRecompute]);

  useEffect(() => {
    if (!normalizedKey) {
      return;
    }

    return editor.registerUpdateListener(() => {
      if (Object.keys(remoteByPeerId).length === 0) {
        return;
      }
      scheduleRecompute();
    });
  }, [editor, normalizedKey, remoteByPeerId, scheduleRecompute]);

  useEffect(() => {
    const rootElement = editor.getRootElement();
    if (!rootElement) {
      return;
    }

    const host = rootElement
      .closest(".notes-editor-inner")
      ?.querySelector(".notes-live-overlay-host") as HTMLElement | null;
    setOverlayHost(host);

    const onScroll = () => {
      scheduleRecompute();
    };
    const onResize = () => {
      scheduleRecompute();
    };

    const observer = new ResizeObserver(() => {
      scheduleRecompute();
    });

    observer.observe(rootElement);
    rootElement.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onResize);

    return () => {
      observer.disconnect();
      rootElement.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      setOverlayHost((current) => (current === host ? null : current));
    };
  }, [editor, scheduleRecompute]);

  const renderedCursorPeerIds = new Set(renderedCursors.map((cursor) => cursor.peerId));

  const chips: RenderedPresenceChip[] = Object.values(remoteByPeerId)
    .filter((peer) => !renderedCursorPeerIds.has(peer.peerId))
    .map((peer) => ({
      peerId: peer.peerId,
      name: toDisplayName(peer.user),
      color: createColor(`${peer.user.email}:${peer.peerId}`),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (!normalizedKey || !overlayHost || (renderedCursors.length === 0 && chips.length === 0)) {
    return null;
  }

  return createPortal(
    <div className="notes-live-cursors-layer" aria-hidden="true">
      {chips.length > 0 ? (
        <div className="notes-live-presence-strip">
          {chips.map((chip) => (
            <span
              key={chip.peerId}
              className="notes-live-presence-chip"
              style={{ borderColor: chip.color }}
            >
              <span
                className="notes-live-presence-chip__dot"
                style={{ backgroundColor: chip.color }}
              >
              </span>
              {chip.name}
            </span>
          ))}
        </div>
      ) : null}
      {renderedCursors.map((cursor) => (
        <div
          key={cursor.peerId}
          className="notes-live-cursor"
          style={{
            left: cursor.left,
            top: cursor.top,
          }}
        >
          <span
            className="notes-live-cursor__caret"
            style={{
              backgroundColor: cursor.color,
              height: cursor.height,
            }}
          />
          <span
            className={`notes-live-cursor__label ${
              cursor.labelPlacement === "below" ? "notes-live-cursor__label--below" : ""
            }`}
            style={{ backgroundColor: cursor.color }}
          >
            {cursor.name}
          </span>
        </div>
      ))}
    </div>,
    overlayHost,
  );
}
