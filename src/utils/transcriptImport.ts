export interface ImportedTranscriptTurn {
  speaker: string;
  content: string;
}

export const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
export const MAX_TRANSCRIPT_TURNS = 10_000;

export function validateTranscriptTurns(value: unknown): ImportedTranscriptTurn[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_TRANSCRIPT_TURNS) {
    throw new Error(`Provide between 1 and ${MAX_TRANSCRIPT_TURNS.toLocaleString()} transcript turns.`);
  }
  const turns = value.map((turn) => {
    if (!turn || typeof turn.speaker !== "string" || typeof turn.content !== "string" ||
        !turn.speaker.trim() || !turn.content.trim() || turn.speaker.length > 200) {
      throw new Error("Each transcript turn needs a speaker and nonempty text.");
    }
    return { speaker: turn.speaker.trim(), content: turn.content.trim() };
  });
  if (new TextEncoder().encode(JSON.stringify(turns)).length > MAX_TRANSCRIPT_BYTES) {
    throw new Error("Transcript is too large. Use a file smaller than 2 MB.");
  }
  return turns;
}

/** Parse locally without inventing speakers or rewriting what was said. */
export function parseTranscript(input: string): ImportedTranscriptTurn[] {
  if (new TextEncoder().encode(input).length > MAX_TRANSCRIPT_BYTES) {
    throw new Error("Transcript is too large. Use a file smaller than 2 MB.");
  }
  const text = input.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (!text) throw new Error("Upload or paste a transcript first.");

  if (text.startsWith("{") || /^\[\s*(?:\{|\[|\]|"|null)/.test(text)) {
    let data;
    try { data = JSON.parse(text); } catch { throw new Error("Invalid JSON. Upload a transcript export or paste plain text."); }
    // Gong API: callTranscripts[].transcript[].sentences[].text.
    const calls = data.callTranscripts;
    if (Array.isArray(calls) && calls.length !== 1) {
      throw new Error("Import one Gong call at a time. This JSON contains multiple or no calls.");
    }
    const rows = Array.isArray(data) ? data : calls?.[0]?.transcript ?? data.transcript ?? data.turns;
    if (!Array.isArray(rows)) throw new Error("JSON must contain transcript turns or a Gong call transcript.");
    if (rows.some((row) => !row || typeof row !== "object" ||
      Array.isArray(row.sentences) && row.sentences.some((sentence: unknown) =>
        !sentence || typeof sentence !== "object" || !("text" in sentence) || typeof sentence.text !== "string"))) {
      throw new Error("JSON contains invalid transcript turns or sentences.");
    }
    return validateTranscriptTurns(rows.map((row) => ({
      speaker: String(row.speaker ?? row.speakerName ?? (row.speakerId != null ? `Speaker ${row.speakerId}` : "Unknown speaker")),
      content: row.content ?? row.text ?? (Array.isArray(row.sentences)
        ? row.sentences.map((sentence: { text?: string }) => sentence.text ?? "").join(" ") : ""),
    })));
  }

  const turns: ImportedTranscriptTurn[] = [];
  let speaker = "Unknown speaker";
  let content: string[] = [];
  const flush = () => {
    if (content.length) turns.push({ speaker, content: content.join("\n").trim() });
    content = [];
  };
  const clock = "\\d{1,2}:\\d{2}(?::\\d{2})?(?:[.,]\\d{1,3})?";
  const timestampOnly = new RegExp(`^[\\[(]?${clock}[\\])]?$`);
  const leadingTimestamp = new RegExp(`^[\\[(]?${clock}[\\])]?\\s+`);
  const timestampedLabel = new RegExp(`^(.{1,200}?)\\s+[\\[(]?${clock}[\\])]?:\\s*(.*)$`);
  const trailingTimestamp = new RegExp(`\\s+[\\[(]?${clock}[\\])]?$`);
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (/^WEBVTT(?:\s|$)/.test(line) || lines[i + 1]?.includes("-->")) continue;
    if (/^(NOTE|STYLE|REGION)(?:\s|$)/.test(line)) {
      while (i + 1 < lines.length && lines[i + 1].trim()) i++;
      continue;
    }
    if (line.includes("-->") && /\d:\d/.test(line)) {
      flush();
      continue;
    }
    if (timestampOnly.test(line)) continue;
    if (!line) { flush(); continue; }
    line = line.replace(leadingTimestamp, "");
    const voice = line.match(/^<v(?:\.[^ >]+)?\s+([^>]+)>(.*?)(?:<\/v>)?$/);
    if (voice) line = `${voice[1]}: ${voice[2].replace(/<\/v>/g, "")}`;
    // Speaker on its own line, followed by a timestamp (common copied exports).
    if (i + 1 < lines.length && timestampOnly.test(lines[i + 1].trim()) && !line.includes(":")) {
      flush(); speaker = line; continue;
    }
    const header = line.match(trailingTimestamp);
    if (header && line.slice(0, header.index).length <= 200 && !line.slice(0, header.index).includes(":")) {
      flush(); speaker = line.replace(trailingTimestamp, "").trim(); continue;
    }
    const timedLabel = line.match(timestampedLabel);
    if (timedLabel) line = `${timedLabel[1]}: ${timedLabel[2]}`;
    const label = line.match(/^(?:-\s*)?(?:\*\*)?\[?([^:\]\n]{1,200})\]?:\s*(?:\*\*)?\s*(.*)$/);
    if (label && !/^https?$/i.test(label[1])) {
      flush();
      speaker = label[1].replace(trailingTimestamp, "").trim();
      if (label[2] && !timestampOnly.test(label[2])) content.push(label[2].replace(leadingTimestamp, ""));
    } else content.push(line);
  }
  flush();
  return validateTranscriptTurns(turns);
}
