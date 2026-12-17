import { UserAvatar, type AvatarStyle } from "./UserAvatar";
import { personAvatarIdentity } from "../utils/emailPeople";

/** One avatar identity for People cards and email senders; no external contact lookup. */
export function PersonAvatar({
  email,
  name,
  isInternal = false,
  photo,
  avatarStyle = "google",
  size = 32,
}: {
  email: string;
  name: string;
  isInternal?: boolean;
  photo?: string | null;
  avatarStyle?: AvatarStyle;
  size?: number;
}) {
  const identity = personAvatarIdentity(email, name);
  return (
    <span
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        borderRadius: "50%",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        overflow: "hidden",
        backgroundColor: isInternal ? undefined : identity.color,
        color: "white",
        fontWeight: 600,
        fontSize: size <= 20 ? 8 : 11,
        lineHeight: 1,
        letterSpacing: "-0.01em",
      }}
    >
      {isInternal ? (
        <UserAvatar
          style={avatarStyle}
          seed={identity.seed}
          size={size}
          googlePhotoUrl={photo}
          googlePhotoAlt={name}
        />
      ) : (
        identity.initials
      )}
    </span>
  );
}
