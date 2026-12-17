import type { EntityId } from "../../types";
import { AllAccountsTasks } from "../AllAccountsTasks";

interface TaskIndexRouteViewProps {
  onOpenAccount: (accountId: EntityId) => void;
  onSelectTask: (taskId: EntityId) => void;
}

export function TaskIndexRouteView({
  onOpenAccount,
  onSelectTask,
}: TaskIndexRouteViewProps) {
  return (
    <div className="account-panel-wrapper ui-fill">
      <AllAccountsTasks
        selectedTaskId={null}
        onSelectedTaskIdChange={(taskId) => {
          if (taskId === null) return;
          onSelectTask(taskId);
        }}
        emptyStateReady={true}
        onOpenAccount={onOpenAccount}
      />
    </div>
  );
}
