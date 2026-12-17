import type { EntityId } from "../../types";
import { AllAccountsTasks } from "../AllAccountsTasks";

interface TaskDetailRouteViewProps {
  taskId: EntityId;
  onOpenAccount: (accountId: EntityId) => void;
  onSelectTask: (taskId: EntityId | null) => void;
}

export function TaskDetailRouteView({
  taskId,
  onOpenAccount,
  onSelectTask,
}: TaskDetailRouteViewProps) {
  return (
    <div className="account-panel-wrapper ui-fill">
      <AllAccountsTasks
        selectedTaskId={taskId}
        onSelectedTaskIdChange={onSelectTask}
        emptyStateReady={true}
        onOpenAccount={onOpenAccount}
      />
    </div>
  );
}
