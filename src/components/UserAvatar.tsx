import { UserAvatar as SharedUserAvatar, type UserAvatarProps } from "../../packages/ui/src/UserAvatar";
import { GenerativeAvatar } from "./GenerativeAvatar";
import { getProxyImageUrl } from "../utils/mediaProxy";
export type { AvatarStyle } from "../../packages/ui/src/UserAvatar";

export function UserAvatar(props: UserAvatarProps) {
  return <SharedUserAvatar {...props} resolvePhotoUrl={getProxyImageUrl} renderGenerativeAvatar={avatar => <GenerativeAvatar {...avatar} />} />;
}
