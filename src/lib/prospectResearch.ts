export type ProspectResearchToolEventKind =
  | "search_started"
  | "searching"
  | "search_completed";

/** True only for lifecycle events emitted by a real Responses API web-search call. */
export function isProspectResearchToolEvent(
  kind: string,
): kind is ProspectResearchToolEventKind {
  return (
    kind === "search_started" ||
    kind === "searching" ||
    kind === "search_completed"
  );
}
