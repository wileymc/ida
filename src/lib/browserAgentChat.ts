import { workspaceHeaders } from "./workspaceHeaders";
import researchTools from "../../shared/agent_research_tools.json";
import researchInstructions from "../../shared/agent_research_instructions.txt?raw";

type Call = { id: string; type: "function"; function: { name: string; arguments: string } };
type Message =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "assistant"; content: string | null; tool_calls: Call[] }
  | { role: "tool"; tool_call_id: string; content: string };

const tools = [
  ...researchTools,
  { name: "search_accounts", description: "Find accounts in the current workspace by name or domain, returning IDs for follow-up reads.", parameters: {
    type: "object", properties: { query: { type: "string" } }, required: ["query"],
  } },
  { name: "search_account_transcripts", description: "Get an overview of stored meeting excerpts across an account with meeting IDs, dates and coverage. For exact records use read_account_records.", parameters: {
    type: "object", properties: { account_id: { type: "string" }, query: { type: "string" } },
  } },
].map((definition) => ({ type: "function", function: definition }));

type CallDelta = { index: number; id?: string; function?: { name?: string; arguments?: string } };

/** Both text and tool arguments can span SSE frames and UTF-8 network chunks. */
async function readStep(response: Response, onChunk: (text: string) => void) {
  if (!response.ok) throw new Error(`Chat request failed (${response.status}): ${await response.text()}`);
  if (!response.body) throw new Error("Chat response body was empty");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const calls = new Map<number, Call>();
  let text = "";
  let buffer = "";
  let finished: string | null = null;
  try {
    frames: while (true) {
      const { value = "", done } = await reader.read();
      buffer += value;
      const lines = buffer.split("\n");
      buffer = done ? "" : lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") break frames;
        if (!data) continue;
        const event = JSON.parse(data);
        if (event.error) throw new Error(event.error.message || "Chat stream failed");
        const choice = event.choices?.[0];
        if (choice?.finish_reason) finished = choice.finish_reason;
        const delta = choice?.delta;
        if (typeof delta?.content === "string") {
          text += delta.content;
          onChunk(delta.content);
        }
        for (const fragment of (delta?.tool_calls ?? []) as CallDelta[]) {
          const call = calls.get(fragment.index) ?? { id: "", type: "function", function: { name: "", arguments: "" } };
          call.id += fragment.id ?? "";
          call.function.name += fragment.function?.name ?? "";
          call.function.arguments += fragment.function?.arguments ?? "";
          calls.set(fragment.index, call);
        }
      }
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }
  if (finished === "length") throw new Error("The model reached its output limit during this step");
  if (calls.size && finished !== "tool_calls") throw new Error("The tool request was interrupted");
  return { text, calls: Array.from(calls.values()) };
}

interface AgentOptions {
  messages: Message[];
  vaultId: string | null;
  accountId: string | null;
  searchAccounts: (query: string) => Promise<unknown>;
  searchTranscripts: (accountId: string, query: string) => Promise<string>;
  onChunk: (text: string) => void;
  onReferences?: (references: unknown[]) => void;
  onStatus: (name: string, phase: "start" | "done" | "error") => void;
}

async function executeCall(call: Call, options: AgentOptions): Promise<string> {
  const { name } = call.function;
  if (!tools.some((tool) => tool.function.name === name)) throw new Error("Unknown tool");
  const args = JSON.parse(call.function.arguments || "{}");
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Invalid tool arguments");
  if (name !== "search_web" && !options.vaultId) throw new Error("No workspace selected");
  if (name === "search_accounts") return JSON.stringify(await options.searchAccounts(String(args.query ?? "")));

  if (name !== "search_web" && !args.account_id) args.account_id = options.accountId;
  if (name === "search_account_transcripts") {
    return options.searchTranscripts(String(args.account_id ?? ""), String(args.query ?? ""));
  }

  const response = await fetch("/api/proxy/agent/tool", {
    method: "POST",
    credentials: "include",
    headers: { ...workspaceHeaders(options.vaultId ?? undefined), "Content-Type": "application/json" },
    body: JSON.stringify({ vault_id: options.vaultId ?? "", name, arguments: args }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) {
    const message = (await response.text()).slice(0, 400);
    throw new Error(`Lookup failed (${response.status}): ${message}`);
  }
  const { result, references } = await response.json();
  if (result === undefined) throw new Error("Lookup returned no result");
  if (Array.isArray(references) && references.length) options.onReferences?.(references);
  return JSON.stringify(result);
}

export async function streamBrowserAgent(options: AgentOptions): Promise<string> {
  const messages: Message[] = [
    { role: "system", content: `You are Ida, the user's workspace assistant. When answering about "my" commitments, use the current user's identity and transcript speaker labels. Attribute only explicit commitments and deadlines.\n${researchInstructions}\n${options.accountId ? "Attached account ID: " + options.accountId : ""}` },
    ...options.messages,
  ];
  const maxSteps = 9;
  for (let step = 1; step <= maxSteps; step++) {
    const finalStep = step === maxSteps;
    if (finalStep) messages.push({ role: "system", content: "Answer using the evidence retrieved so far and disclose material gaps." });
    const response = await fetch("/api/proxy/openai/chat", {
      method: "POST", credentials: "include", headers: { ...workspaceHeaders(options.vaultId ?? undefined), "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.5", messages, stream: true, ...(!finalStep && { tools }) }),
    });
    const { text, calls } = await readStep(response, options.onChunk);
    if (!calls.length) {
      if (!text.trim()) throw new Error("The agent returned an empty answer");
      return text;
    }
    if (finalStep) throw new Error("The agent did not finish its answer");
    messages.push({ role: "assistant", content: text || null, tool_calls: calls });
    for (const call of calls) {
      const name = call.function.name;
      options.onStatus(name, "start");
      let content: string;
      try {
        content = await executeCall(call, options);
        options.onStatus(name, "done");
      } catch (error) {
        content = JSON.stringify({ error: error instanceof Error ? error.message : "Lookup failed" });
        options.onStatus(name, "error");
      }
      messages.push({ role: "tool", tool_call_id: call.id, content });
    }
  }
  throw new Error("The agent exhausted its tool steps");
}
