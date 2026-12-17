import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { streamBrowserAgent } from "../src/lib/browserAgentChat";

const originals = globalThis.fetch;
afterEach(() => { globalThis.fetch = originals; });
const line = (delta: unknown, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`;
function toolStep(name: string, args: string, id: string) {
  return new Response(line({ tool_calls: [{ index: 0, id, function: { name, arguments: args.slice(0, 3) } }] })
    + line({tool_calls: [{index: 0, function: {arguments: args.slice(3)} }]}, "tool_calls"));
}

describe("account agent research", () => {
  it("searches the attached account, opens a thread, and searches the public web with only its query", async () => {
    const calls: { name: string; vault_id: string; arguments: Record<string, string> }[] = [];
    const status: string[] = [];
    const references: unknown[] = [];
    let step = 0;
    spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const body = JSON.parse(String(init?.body));
      if (input === "/api/proxy/agent/tool") {
        calls.push(body);
        return Response.json({references:[{account_id:"account-a",thread_id:"abc"}], result: body.name === "search_account_emails" && !body.arguments.thread_id
          ? { threads: [{ thread_id: "abc" }] }
          : body.name === "search_web" ? { sources: [{ url: "https://example.com" }] } : { text: "Private proposal" }});
      }
      expect(input).toBe("/api/proxy/openai/chat");
      expect(body.tools.map((t: { function: { name: string } }) => t.function.name).sort()).toEqual([
        "read_account_records", "search_account_emails", "search_account_transcripts", "search_accounts", "search_web",
      ]);
      step++;
      if (step === 1) return toolStep("search_account_emails", '{"query":"pricing"}', "a");
      if (step === 2) {
        expect(body.messages.at(-1).content).toContain("abc");
        return toolStep("search_account_emails", '{"thread_id":"abc"}', "b");
      }
      if (step === 3) return toolStep("search_web", '{"query":"Example pricing"}', "c");
      expect(body.messages.filter((m: { role: string }) => m.role === "tool")).toHaveLength(3);
      return new Response(line({ content: "Here is the comparison." }, "stop"));
    });
    const result = await streamBrowserAgent({
      vaultId: "workspace", accountId: "account-a", messages: [{ role: "user", content: "Compare our offer to their public price." }],
      searchAccounts: async () => [], searchTranscripts: async () => "",
      onReferences: (refs) => references.push(...refs),
      onStatus: (name, phase) => status.push(`${name} ${phase}`), onChunk: () => {},
    });
    expect(result).toBe("Here is the comparison.");
    expect(calls.map((c) => c.arguments)).toEqual([{query:"pricing",account_id:"account-a"}, {thread_id:"abc",account_id:"account-a"}, {query:"Example pricing"}]);
    expect(calls.every((c) => c.vault_id === "workspace")).toBe(true);
    expect(status).toHaveLength(6);
    expect(references).toContainEqual({account_id:"account-a",thread_id:"abc"});
  });

  it("returns a tool error for an unknown capability without dispatching it", async () => {
    let steps = 0;
    spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(url).toBe("/api/proxy/openai/chat");
      if (++steps === 1) return toolStep("read_file", '{"path":"test"}', "bad");
      expect(JSON.parse(String(init?.body)).messages.at(-1).content).toContain("Unknown tool");
      return new Response(line({ content: "I can search account records." }));
    });
    await streamBrowserAgent({ vaultId:"v", accountId:null, messages:[], searchAccounts:async()=>[], searchTranscripts:async()=>"", onChunk:()=>{}, onStatus:()=>{} });
    expect(steps).toBe(2);
  });
});
