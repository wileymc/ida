import { useMemo } from "react";
import { usePresence } from "../hooks/usePresence";
import type { PresenceUser } from "../types";
import { getProxyImageUrl } from "../utils/mediaProxy";
import "./PresenceAvatars.css";

interface PresenceAvatarsProps {
  maxVisible?: number;
  className?: string;
}

function getInitials(user: PresenceUser): string {
  const base = user.name || user.email || "";
  const parts = base.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

export function PresenceAvatars({ maxVisible = 5, className }: PresenceAvatarsProps) {
  const { users } = usePresence();

  const expandedUsers = useMemo(() => {
    return users.flatMap((user, userIndex) => {
      const connectionCount = Math.max(1, user.connections || 1);
      return Array.from({ length: connectionCount }, (_, connectionIndex) => ({
        ...user,
        connectionOrdinal: connectionIndex + 1,
        listKey: `${user.email}-${userIndex}-${connectionIndex}`,
      }));
    });
  }, [users]);

  const { visible, extraCount } = useMemo(() => {
    const visibleUsers = expandedUsers.slice(0, maxVisible);
    return {
      visible: visibleUsers,
      extraCount: Math.max(expandedUsers.length - visibleUsers.length, 0),
    };
  }, [expandedUsers, maxVisible]);

  if (expandedUsers.length <= 1) return null;

  return (
    <div className={`presence-avatars ${className ?? ""}`.trim()}>
      <div className="presence-avatars__list" aria-label="Active collaborators">
        {visible.map((user) => (
          <div
            key={user.listKey}
            className="presence-avatars__item"
            title={`${user.name || user.email}${user.connections > 1 ? ` (tab ${user.connectionOrdinal})` : ""}`}
          >
            {user.picture ? (
              <img
                src={getProxyImageUrl(user.picture) ?? user.picture}
                alt={user.name || user.email}
                className="presence-avatars__image"
              />
            ) : (
              <span className="presence-avatars__initials">
                {getInitials(user)}
              </span>
            )}
          </div>
        ))}
        {extraCount > 0 && (
          <div className="presence-avatars__item presence-avatars__item--more" title={`${extraCount} more`}>
            <span className="presence-avatars__more">+{extraCount}</span>
          </div>
        )}
      </div>
    </div>
  );
}
