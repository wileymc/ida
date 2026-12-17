import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { invoke } from "../../lib/platform";
import { queryKeys } from "../../lib/queryClient";
import { MAX_TRANSCRIPT_BYTES, parseTranscript } from "../../utils/transcriptImport";
import { resolveSessionTitle } from "../../utils/sessionTitles";
import type { Session } from "../../types";
import { CloseIcon, FileIcon } from "../icons";
import { FileDropzone } from "../FileDropzone";
import { toast } from "sonner";
import "./Modal.css";
import "./UploadTranscriptModal.css";

export function UploadTranscriptModal({ session, onClose }: { session: Session; onClose: () => void }) {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const fileVersion = useRef(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const queryClient = useQueryClient();
  const parsed = useMemo(() => {
    if (!text.trim()) return { turns: [], error: "" };
    try { return { turns: parseTranscript(text), error: "" }; }
    catch (e) { return { turns: [], error: e instanceof Error ? e.message : String(e) }; }
  }, [text]);
  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    return () => { fileVersion.current++; previousFocus?.focus(); };
  }, []);
  const close = () => { if (!busy && !reading) onClose(); };
  const readFiles = async (files: File[]) => {
    if (busy || reading) return;
    setError("");
    if (files.length !== 1) { setError("Choose one transcript file at a time."); return; }
    const file = files[0];
    if (file.size > MAX_TRANSCRIPT_BYTES) { setError("Choose a transcript smaller than 2 MB."); return; }
    if (!/\.(txt|md|srt|vtt|json)$/i.test(file.name)) {
      setError("Use a TXT, Markdown, SRT, VTT, or JSON transcript export."); return;
    }
    const version = ++fileVersion.current;
    setReading(true);
    try {
      const value = await file.text();
      if (version === fileVersion.current) {
        if (!value.trim()) { setError("This file is empty. Choose a transcript with text."); return; }
        setText(value); setSelectedFile(file);
      }
    } catch {
      if (version === fileVersion.current) setError("Could not read this file. Try pasting the transcript.");
    } finally {
      if (version === fileVersion.current) setReading(false);
    }
  };

  return createPortal(
    <div className="modal-overlay" onClick={close}>
      <div className="modal-content transcript-import" role="dialog" aria-modal="true"
        aria-labelledby="transcript-import-title" onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") { e.stopPropagation(); close(); }
          if (e.key === "Tab") {
            const controls = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(
              'button:not(:disabled), input:not(:disabled):not([hidden]), textarea:not(:disabled), [tabindex="0"]',
            ));
            const first = controls[0], last = controls[controls.length - 1];
            if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
            else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
          }
        }}>
        <div className="modal-header">
          <h2 id="transcript-import-title">Upload transcript</h2>
          <button className="modal-close-btn" aria-label="Close" disabled={busy || reading} onClick={close}>
            <CloseIcon width={18} height={18} />
          </button>
        </div>
        <form className="transcript-import__body" aria-busy={busy || reading} onSubmit={async (e) => {
          e.preventDefault();
          if (busy || reading || !parsed.turns.length) return;
          setBusy(true); setError("");
          try {
            await invoke("import_session_transcript", { sessionId: session.id, turns: parsed.turns });
            await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.detail(session.id) });
            await queryClient.invalidateQueries({ queryKey: queryKeys.sessions.transcript(session.id) });
            toast.success(`Imported ${parsed.turns.length} transcript turns`);
            onClose();
          } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
          finally { setBusy(false); }
        }}>
          <p className="transcript-import__intro">Attach a transcript to <strong>{resolveSessionTitle(session)}</strong>.<br />Existing transcript text will be kept.</p>
          <FileDropzone accept=".txt,.md,.srt,.vtt,.json,text/plain,application/json"
            label={selectedFile ? "Drop a replacement file, or browse" : undefined}
            description="TXT, Markdown, SRT, VTT, or Gong JSON · up to 2 MB"
            disabled={busy || reading} onFiles={(files) => { void readFiles(files); }} />
          <div className="transcript-import__file-status" role="status" aria-live="polite">
            {reading ? <span>Reading transcript file…</span> : selectedFile && <div className="transcript-import__file">
              <FileIcon width={20} height={20} />
              <div className="transcript-import__file-details">
                <strong title={selectedFile.name}>{selectedFile.name}</strong>
                <small>{selectedFile.size < 1024 ? `${selectedFile.size} B` : `${(selectedFile.size / 1024).toFixed(1)} KB`} · {parsed.error || !parsed.turns.length ? "Needs attention" : "Ready to import"}</small>
              </div>
              <button type="button" className="modal-close-btn" aria-label="Remove transcript file" disabled={busy}
                onClick={() => { setSelectedFile(null); setText(""); setError(""); inputRef.current?.focus(); }}>
                <CloseIcon width={16} height={16} />
              </button>
            </div>}
          </div>
          <label className="transcript-import__paste-label" htmlFor="transcript-paste">Or paste a transcript</label>
          <textarea ref={inputRef} id="transcript-paste" rows={9} value={text} disabled={busy || reading}
            placeholder={"Jane Smith 00:12\nLet's discuss the next steps.\n\nAlex Jones 00:20\nSounds good."}
            aria-invalid={!!parsed.error} aria-describedby={(error || parsed.error) ? "transcript-import-error" : undefined}
            onChange={(e) => { setText(e.target.value); setSelectedFile(null); setError(""); }} />
          {parsed.turns.length > 0 && <div className="transcript-import__preview" tabIndex={0}>
            <strong>Preview · {parsed.turns.length} turns · {new Set(parsed.turns.map((t) => t.speaker)).size} speakers</strong>
            {parsed.turns.slice(0, 4).map((turn, index) => <p key={index}><b>{turn.speaker}:</b> {turn.content}</p>)}
            {parsed.turns.some((t) => t.speaker === "Unknown speaker") && <small>Text without a speaker label will be saved as “Unknown speaker”.</small>}
          </div>}
          {(error || parsed.error) && <p id="transcript-import-error" className="transcript-import__error" role="alert">{error || parsed.error}</p>}
          <div className="modal-footer">
            <button type="button" className="btn-secondary" disabled={busy || reading} onClick={close}>Cancel</button>
            <button type="submit" className="btn-primary" disabled={busy || reading || !parsed.turns.length}>
              {busy ? "Importing…" : reading ? "Reading file…" : "Import transcript"}
            </button>
          </div>
        </form>
      </div>
    </div>, document.body,
  );
}
