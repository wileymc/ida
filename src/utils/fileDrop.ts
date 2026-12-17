export function hasFilePayload(dataTransfer: DataTransfer | null): boolean {
  return !!dataTransfer && (
    Array.from(dataTransfer.types).includes("Files") || dataTransfer.files.length > 0
  );
}

// Cancel native file navigation without stopping events from reaching upload zones.
export function installFileDropNavigationGuard(target: Window): () => void {
  const preventFileNavigation = (event: DragEvent) => {
    if (hasFilePayload(event.dataTransfer)) event.preventDefault();
  };
  target.addEventListener("dragover", preventFileNavigation, true);
  target.addEventListener("drop", preventFileNavigation, true);
  return () => {
    target.removeEventListener("dragover", preventFileNavigation, true);
    target.removeEventListener("drop", preventFileNavigation, true);
  };
}
