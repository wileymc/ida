import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { runChatStream } from "../src/lib/chatStream";
import { invoke, listen } from "../src/lib/platform";

const SOURCES = "\n\n**Sources:**\n- [Handbook](https://example.test/handbook)";
const encoder = new TextEncoder();

function chatChunk(content: string): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
}

describe("chat turn streaming", () => {
  let browser: EventTarget;
  let restoreGlobals: () => void;
  let chatResponse: (question: string) => Response;

  beforeEach(() => {
    const localStorage = {
      getItem: (key: string) => key === "ida_workspace_config"
        ? JSON.stringify({ active_vaults: [{ vault_id: "test-vault" }] })
        : null,
    };
    browser = Object.assign(new EventTarget(), { localStorage });
    const fetch = async (input: string, init?: RequestInit) => {
      if (input === "/api/proxy/openai/embeddings") {
        return Response.json({ data: [{ embedding: [1] }] });
      }
      if (input === "/api/sync/vault/test-vault/search") {
        return Response.json({
          results: [{ title: "Handbook", url: "https://example.test/handbook", score: 0.9 }],
        });
      }
      if (input === "/api/proxy/openai/chat") {
        return chatResponse(JSON.parse(String(init?.body)).messages.at(-1).content);
      }
      throw new Error(`Unexpected fetch ${input}`);
    };
    const replacements = { window: browser, localStorage, fetch };
    const originals = Object.getOwnPropertyDescriptors(globalThis);
    for (const [name, value] of Object.entries(replacements)) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
    restoreGlobals = () => {
      for (const name of Object.keys(replacements)) {
        if (originals[name]) Object.defineProperty(globalThis, name, originals[name]);
        else Reflect.deleteProperty(globalThis, name);
      }
    };
  });

  afterEach(() => restoreGlobals());

  it("keeps overlapping turns separate and returns the complete response to each caller", async () => {
    let finishDocs!: () => void;
    const docsStream = new ReadableStream({
      start(controller) {
        controller.enqueue(chatChunk("Docs answer"));
        finishDocs = () => controller.close();
      },
    });
    chatResponse = (question) => question === "Docs"
      ? new Response(docsStream)
      : new Response(chatChunk("Agent answer"));

    const docsUpdates: string[] = [];
    const agentUpdates: string[] = [];
    const docsTurn = runChatStream("doc_chat", { message: "Docs" }, (text) => docsUpdates.push(text));
    const agentTurn = runChatStream("agent_chat", { message: "Agent" }, (text) => agentUpdates.push(text));

    try {
      expect(await agentTurn).toBe("Agent answer");
    } finally {
      finishDocs();
    }
    expect(await docsTurn).toBe(`Docs answer${SOURCES}`);
    expect(agentUpdates).toEqual(["Agent answer"]);
    expect(docsUpdates).toEqual(["Docs answer", `Docs answer${SOURCES}`]);
  });

  it.each(["[DONE]", "EOF"])("emits sources before legacy completion at %s", async (terminal) => {
    chatResponse = () => new Response(
      new TextDecoder().decode(chatChunk("Answer"))
        + (terminal === "[DONE]" ? "data: [DONE]\n\n" : ""),
    );
    const events: string[] = [];
    const unlistenChunk = await listen<string>("chat-stream-chunk", ({ payload }) => events.push(payload));
    const unlistenDone = await listen("chat-stream-done", () => {
      events.push("done");
      unlistenChunk();
    });
    try {
      expect(await invoke("doc_chat", { message: "Docs" })).toBe(`Answer${SOURCES}`);
      expect(events).toEqual(["Answer", SOURCES, "done"]);
    } finally {
      unlistenChunk();
      unlistenDone();
    }
  });

  it("disposes turn and tool listeners after a failed command", async () => {
    chatResponse = () => new Response("unavailable", { status: 503 });
    const add = spyOn(browser, "addEventListener");
    const remove = spyOn(browser, "removeEventListener");
    await expect(
      runChatStream("agent_chat", { message: "Agent" }, () => {}, () => {}),
    ).rejects.toThrow("Chat request failed (503)");

    expect(add.mock.calls.map(([name]) => name)).toEqual([
      expect.stringMatching(/^ida:chat-stream-chunk:/),
      expect.stringMatching(/^ida:agent-tool-status:/),
    ]);
    expect(remove.mock.calls).toEqual(add.mock.calls);
  });
});
