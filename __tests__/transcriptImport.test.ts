import { describe, expect, it } from "bun:test";
import { MAX_TRANSCRIPT_BYTES, parseTranscript, validateTranscriptTurns } from "../src/utils/transcriptImport";

describe("transcript import", () => {
  it("parses copied speaker/timestamp headers and multiline turns in order", () => {
    expect(parseTranscript("Jane Smith 00:12\nHello.\nMore detail.\n\nAlex Jones 00:20\nThanks.")).toEqual([
      { speaker: "Jane Smith", content: "Hello.\nMore detail." },
      { speaker: "Alex Jones", content: "Thanks." },
    ]);
    expect(parseTranscript("Jane Smith\n00:12\nHello.\nAlex Jones\n00:20\nThanks.")).toEqual([
      { speaker: "Jane Smith", content: "Hello." }, { speaker: "Alex Jones", content: "Thanks." },
    ]);
  });
  it("accepts timestamped labels and IDA Markdown speaker labels", () => {
    expect(parseTranscript("[00:12] Jane: Hello.\n[00:20] Alex: Thanks.")).toEqual([
      { speaker: "Jane", content: "Hello." }, { speaker: "Alex", content: "Thanks." },
    ]);
    expect(parseTranscript("- **Jane:** Hello.\n- **Alex:** Thanks.")).toEqual([
      { speaker: "Jane", content: "Hello." }, { speaker: "Alex", content: "Thanks." },
    ]);
  });
  it("accepts parenthesized timestamps without mixing them into speakers", () => {
    expect(parseTranscript("Jane (00:12)\nHello.\n(00:20) Alex: Thanks.")).toEqual([
      { speaker: "Jane", content: "Hello." }, { speaker: "Alex", content: "Thanks." },
    ]);
  });
  it("parses speaker headers with timestamps before the colon", () => {
    expect(parseTranscript("Jane (00:12): Hello.\nAlex: 00:20\nThanks.")).toEqual([
      { speaker: "Jane", content: "Hello." }, { speaker: "Alex", content: "Thanks." },
    ]);
  });
  it("parses SRT cues without storing cue indexes or timestamps", () => {
    expect(parseTranscript("1\r\n00:00:01,000 --> 00:00:03,000\r\nJane: Hello.\r\n\r\n2\r\n00:00:03,000 --> 00:00:05,000\r\nAlex: Thanks.")).toEqual([
      { speaker: "Jane", content: "Hello." }, { speaker: "Alex", content: "Thanks." },
    ]);
  });
  it("parses VTT voice tags and excludes NOTE metadata", () => {
    expect(parseTranscript("WEBVTT\n\nNOTE exported call\nmetadata\n\n00:00:01.000 --> 00:00:03.000\n<v Jane>Hello.</v>\n\n00:00:03.000 --> 00:00:05.000\n<v Alex>Thanks.</v>")).toEqual([
      { speaker: "Jane", content: "Hello." }, { speaker: "Alex", content: "Thanks." },
    ]);
  });
  it("maps Gong JSON sentences to the existing speaker/content structure", () => {
    expect(parseTranscript(JSON.stringify({ callTranscripts: [{ transcript: [
      { speakerId: "42", sentences: [{ text: "Hello." }, { text: "Next steps?" }] },
      { speakerId: "17", sentences: [{ text: "Friday." }] },
    ] }] }))).toEqual([
      { speaker: "Speaker 42", content: "Hello. Next steps?" }, { speaker: "Speaker 17", content: "Friday." },
    ]);
    expect(parseTranscript('[{"speaker":"Jane","text":"Hello."}]')).toEqual([{ speaker: "Jane", content: "Hello." }]);
  });
  it("preserves unlabeled prose without inventing speaker identity", () => {
    expect(parseTranscript("We agreed to follow up.\nPricing is due Friday.")).toEqual([
      { speaker: "Unknown speaker", content: "We agreed to follow up.\nPricing is due Friday." },
    ]);
  });
  it("rejects empty, oversized, invalid, or multi-call data", () => {
    expect(() => parseTranscript(" ")).toThrow();
    expect(() => parseTranscript("x".repeat(MAX_TRANSCRIPT_BYTES + 1))).toThrow("too large");
    expect(() => parseTranscript('{"transcript":')).toThrow("Invalid JSON");
    expect(() => parseTranscript('[null]')).toThrow("invalid transcript");
    expect(() => parseTranscript('{"transcript":[{"sentences":[null]}]}')).toThrow("invalid transcript");
    expect(() => parseTranscript('{"unrelated":true}')).toThrow("JSON must contain");
    expect(() => parseTranscript('{"callTranscripts":[{},{}]}')).toThrow("one Gong call");
    expect(() => validateTranscriptTurns([{ speaker: "Jane", content: "" }])).toThrow();
    expect(() => validateTranscriptTurns([{ speaker: "x".repeat(201), content: "Hello" }])).toThrow();
  });
});
