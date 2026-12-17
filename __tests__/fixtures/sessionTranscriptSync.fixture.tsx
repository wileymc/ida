import { afterEach, describe, expect, it, mock } from "bun:test";
import { Window } from "happy-dom";
import type { TranscriptTurn } from "../../src/types";
import type { SessionTranscriptData } from "../../src/utils/sessionTranscript";

const testWindow = new Window({ url: "http://localhost" });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node"]) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    value: key === "window" ? testWindow : (testWindow as any)[key],
  });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

type Handler = (event: { payload: { domains?: string[] } }) => void;
const listeners = new Set<Handler>();
const reads: string[] = [];
let snapshot: SessionTranscriptData = { transcriptions: [] };
let load: (sessionId: string) => Promise<SessionTranscriptData> = async () => snapshot;
mock.module("../../src/lib/platform", () => ({
  invoke: async (command: string, { sessionId }: { sessionId: string }) => {
    expect(command).toBe("get_session_data");
    reads.push(sessionId);
    return load(sessionId);
  },
  listen: async (event: string, handler: Handler) => {
    expect(event).toBe("sync-data-changed");
    listeners.add(handler);
    return () => listeners.delete(handler);
  },
}));

const { act, useState, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useSessionTranscriptSync } = await import("../../src/hooks/useSessionTranscriptSync");

type Props = { sessionId: string | null; capturing: boolean; switching: boolean };
let props: Props;
let container: HTMLDivElement;
let render: (patch?: Partial<Props>) => Promise<void>;
let unmount: (() => Promise<void>) | null = null;
let visible: TranscriptTurn[] = [];
function Harness({ sessionId, capturing, switching }: Props) {
  const [turns, setTurns] = useState<TranscriptTurn[]>([{
    id: 99, speaker: "Live speaker", text: "Unsaved live turn", timestamp: new Date(0),
  }]);
  useSessionTranscriptSync(sessionId, capturing, switching, setTurns);
  visible = turns;
  return <div>{turns.map((turn) => turn.text).join(" | ")}</div>;
}
const transcript = (content: string, id = 1): SessionTranscriptData => ({
  transcriptions: [{ id, speaker: "Alex", content, timestamp: 1790258432 }],
});
async function flush() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 160)); });
}
async function emit(domains?: string[]) {
  await act(async () => {
    for (const handler of listeners) handler({ payload: { domains } });
  });
}
async function mount(patch: Partial<Props> = {}) {
  reads.length = 0;
  snapshot = transcript("Saved turn");
  load = async () => snapshot;
  props = { sessionId: "meeting-a", capturing: false, switching: false, ...patch };
  container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  render = async (patch = {}) => {
    props = { ...props, ...patch };
    await act(async () => { root.render(<StrictMode><Harness {...props} /></StrictMode>); });
  };
  unmount = async () => {
    await act(async () => { root.unmount(); await Promise.resolve(); });
    container.remove();
    unmount = null;
  };
  await render();
}
afterEach(async () => {
  await unmount?.();
  expect(listeners.size).toBe(0);
});

describe("displayed transcript sync", () => {
  it("shows imported segments and remote edits/deletions without a page reload", async () => {
    await mount();
    await flush();
    snapshot = transcript("Imported CLI turn");
    await emit(["sessions"]);
    await flush();
    expect(container.textContent).toBe("Imported CLI turn");
    expect(visible[0].speaker).toBe("Alex");
    expect(visible[0].timestamp.getTime()).toBe(1790258432000);
    snapshot = transcript("Edited speaker turn");
    snapshot.transcriptions[0].speaker = "Mark";
    await emit(["sessions"]);
    await flush();
    expect(visible[0].speaker).toBe("Mark");
    expect(container.textContent).toBe("Edited speaker turn");
    snapshot = { transcriptions: [] };
    await emit(["sessions"]);
    await flush();
    expect(visible).toEqual([]);
  });

  it("batches import bursts, ignores unrelated events, and handles broad sync", async () => {
    await mount();
    await flush();
    reads.length = 0;
    await emit(["accounts"]);
    await flush();
    expect(reads).toHaveLength(0);
    snapshot = transcript("Batch result");
    for (let i = 0; i < 85; i++) await emit(["sessions"]);
    await flush();
    expect(reads).toHaveLength(1);
    expect(container.textContent).toBe("Batch result");
    snapshot = transcript("Catch-up result");
    await emit();
    await flush();
    expect(container.textContent).toBe("Catch-up result");
  });

  it("preserves live turns while recording and reconciles when recording stops", async () => {
    await mount({ capturing: true });
    await emit(["sessions"]);
    await flush();
    expect(container.textContent).toBe("Unsaved live turn");
    expect(reads).toHaveLength(0);
    snapshot = transcript("Persisted recording and import");
    await render({ capturing: false });
    await flush();
    expect(container.textContent).toBe("Persisted recording and import");
  });

  it("does not apply an in-flight read after recording starts", async () => {
    await mount();
    let resolve!: (data: SessionTranscriptData) => void;
    load = () => new Promise((done) => { resolve = done; });
    await flush();
    await render({ capturing: true });
    await act(async () => { resolve(transcript("Stale persisted turn")); });
    expect(container.textContent).toBe("Unsaved live turn");
  });

  it("rejects results from the old meeting and waits for switching to finish", async () => {
    await mount();
    let resolve!: (data: SessionTranscriptData) => void;
    load = () => new Promise((done) => { resolve = done; });
    await flush();
    await render({ sessionId: "meeting-b", switching: true });
    await act(async () => { resolve(transcript("Meeting A stale turn")); });
    expect(container.textContent).toBe("Unsaved live turn");
    load = async () => transcript("Meeting B turn");
    await render({ switching: false });
    await flush();
    expect(container.textContent).toBe("Meeting B turn");
    expect(reads).toEqual(["meeting-a", "meeting-b"]);
  });

  it("rejects an older read when another sync arrives during it", async () => {
    await mount();
    let resolve!: (data: SessionTranscriptData) => void;
    load = () => new Promise((done) => { resolve = done; });
    await flush();
    load = async () => transcript("Newest snapshot");
    await emit(["sessions"]);
    await act(async () => { resolve(transcript("Older snapshot")); });
    expect(container.textContent).toBe("Unsaved live turn");
    await flush();
    expect(container.textContent).toBe("Newest snapshot");
  });

  it("cleans up pending work and listeners when closed", async () => {
    await mount();
    await unmount!();
    await flush();
    expect(reads).toHaveLength(0);
  });
});
