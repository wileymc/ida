import { TaskAssigneePicker as SharedTaskAssigneePicker, type TaskAssigneePickerProps } from "../../../packages/ui/src/TaskAssigneePicker";
import { UserAvatar } from "../UserAvatar";
export type { TaskAssigneePickerProps } from "../../../packages/ui/src/TaskAssigneePicker";

export function TaskAssigneePicker(props: TaskAssigneePickerProps) {
  return <SharedTaskAssigneePicker {...props} renderAvatar={(user, size) => <UserAvatar style={props.avatarStyle ?? "google"} seed={user.email || user.id || ""} size={size} googlePhotoUrl={user.picture} googlePhotoAlt={user.name ?? user.email} />} />;
}
