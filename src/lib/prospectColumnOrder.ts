export type ProspectColumnDropPlacement = "before" | "after";

const STORAGE_KEY_PREFIX = "ida.prospects.column-order.v1";

export function prospectColumnOrderStorageKey(workspaceId: string): string {
  return `${STORAGE_KEY_PREFIX}:${workspaceId}`;
}

export function reconcileProspectColumnOrder(
  savedOrder: readonly string[],
  defaultOrder: readonly string[],
): string[] {
  const knownColumns = new Set(defaultOrder);
  const seenColumns = new Set<string>();
  const reconciled = savedOrder.filter((columnId) => {
    if (!knownColumns.has(columnId) || seenColumns.has(columnId)) return false;
    seenColumns.add(columnId);
    return true;
  });

  for (let index = 0; index < defaultOrder.length; index += 1) {
    const columnId = defaultOrder[index];
    if (seenColumns.has(columnId)) continue;

    const nextKnownColumn = defaultOrder
      .slice(index + 1)
      .find((candidate) => seenColumns.has(candidate));
    const insertionIndex = nextKnownColumn
      ? reconciled.indexOf(nextKnownColumn)
      : reconciled.length;
    reconciled.splice(insertionIndex, 0, columnId);
    seenColumns.add(columnId);
  }

  return reconciled;
}

export function moveProspectColumn(
  currentOrder: readonly string[],
  sourceId: string,
  targetId: string,
  placement: ProspectColumnDropPlacement,
): string[] {
  if (sourceId === targetId || !currentOrder.includes(sourceId)) {
    return [...currentOrder];
  }

  const nextOrder = currentOrder.filter((columnId) => columnId !== sourceId);
  const targetIndex = nextOrder.indexOf(targetId);
  if (targetIndex < 0) return [...currentOrder];

  nextOrder.splice(targetIndex + (placement === "after" ? 1 : 0), 0, sourceId);
  return nextOrder;
}
