import { useState, useEffect } from "react";
import { LogEntry, UserInfo } from "../types";

export function useAppState() {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [testInput, setTestInput] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [editedPrompt, setEditedPrompt] = useState("");
  const [logsMinimized, setLogsMinimized] = useState(false);
  const [devMode, setDevMode] = useState(() => {
    const saved = localStorage.getItem("devMode");
    return saved === "true";
  });
  // Independent panel visibility states (VS Code-style)
  const [showNotes, setShowNotes] = useState(() => {
    const saved = localStorage.getItem("showNotes");
    return saved !== "false"; // Default to true
  });
  const [showTranscription, setShowTranscription] = useState(() => {
    const saved = localStorage.getItem("showTranscription");
    return saved === "true"; // Default to false
  });
  const [userInfo, setUserInfo] = useState<UserInfo | null>(null);
  const [currentSessionId, setCurrentSessionId] = useState<number | null>(null);

  const addLog = (type: LogEntry["type"], message: string) => {
    const timestamp = new Date().toLocaleTimeString("en-US", { hour12: false });
    setLogs((prev) => [...prev.slice(-99), { timestamp, type, message }]); // Keep last 100 logs
  };

  // Persist devMode to localStorage
  useEffect(() => {
    localStorage.setItem("devMode", devMode.toString());
  }, [devMode]);

  // Persist panel visibility states to localStorage
  useEffect(() => {
    localStorage.setItem("showNotes", showNotes.toString());
  }, [showNotes]);

  useEffect(() => {
    localStorage.setItem("showTranscription", showTranscription.toString());
  }, [showTranscription]);


  return {
    logs,
    setLogs,
    addLog,
    isSaving,
    setIsSaving,
    testInput,
    setTestInput,
    systemPrompt,
    setSystemPrompt,
    editedPrompt,
    setEditedPrompt,
    logsMinimized,
    setLogsMinimized,
    devMode,
    setDevMode,
    showNotes,
    setShowNotes,
    showTranscription,
    setShowTranscription,
    userInfo,
    setUserInfo,
    currentSessionId,
    setCurrentSessionId,
  };
}
