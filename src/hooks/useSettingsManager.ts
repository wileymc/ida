import { useState, useCallback } from "react";
import { toast } from "sonner";
import { invoke, askDialog } from "../lib/platform";
import { toastError } from "../utils/toastUtils";
import type { SettingsSection } from "../components/settings/SettingsView";

export interface SettingsManagerDeps {
  addLog: (type: "info" | "error" | "transcription", message: string) => void;
  setSettingsSection: (section: any) => void;
  setLastOpenedSettingsSection: (section: any) => void;
  lastOpenedSettingsSection: any;
  navigateToSettingsSection?: (section: SettingsSection) => void;
}

export function useSettingsManager(
  depsRef: React.RefObject<SettingsManagerDeps>,
) {
  const [systemPrompt, setSystemPrompt] = useState("");
  const [defaultSystemPrompt, setDefaultSystemPrompt] = useState("");
  const [docsBaseUrl, setDocsBaseUrl] = useState("");
  const [editedPrompt, setEditedPrompt] = useState("");

  const openSettings = useCallback(
    (section?: SettingsSection) => {
      const deps = depsRef.current!;
      const nextSection = section ?? deps.lastOpenedSettingsSection;
      deps.setSettingsSection(nextSection);
      if (section) {
        deps.setLastOpenedSettingsSection(section);
      }
      deps.navigateToSettingsSection?.(nextSection);
    },
    [depsRef],
  );

  const handleSettingsSectionChange = useCallback(
    (section: SettingsSection) => {
      const deps = depsRef.current!;
      deps.setSettingsSection(section);
      deps.setLastOpenedSettingsSection(section);
      deps.navigateToSettingsSection?.(section);
    },
    [depsRef],
  );

  const handleOpenPromptEditor = useCallback(() => {
    setEditedPrompt(systemPrompt);
    openSettings("system-prompt");
  }, [systemPrompt, openSettings]);

  const handleSavePrompt = useCallback(async () => {
    try {
      await invoke("set_system_prompt", { prompt: editedPrompt });
      setSystemPrompt(editedPrompt);
      depsRef.current!.addLog("info", "System prompt updated successfully");
    } catch (error) {
      depsRef.current!.addLog("error", `Failed to update system prompt: ${error}`);
      alert(`Error: ${error}`);
    }
  }, [editedPrompt, depsRef]);

  const handleResetPrompt = useCallback(async () => {
    const confirmed = await askDialog(
      "Reset to default system prompt? This will reload the app.",
    );
    if (confirmed) {
      try {
        const defaultPrompt = await invoke<string>("get_system_prompt");
        await invoke("set_system_prompt", { prompt: defaultPrompt });
        window.location.reload();
      } catch (error) {
        depsRef.current!.addLog("error", `Failed to reset prompt: ${error}`);
      }
    }
  }, [depsRef]);

  const handleSaveDocsBaseUrl = useCallback(
    async (value: string) => {
      const trimmed = value.trim();
      try {
        await invoke("set_docs_base_url", { baseUrl: trimmed || null });
        setDocsBaseUrl(trimmed);
        if (trimmed) {
          localStorage.setItem("docsBaseUrl", trimmed);
        } else {
          localStorage.removeItem("docsBaseUrl");
        }
        if (trimmed) {
          depsRef.current!.addLog("info", `Docs base URL set to ${trimmed}`);
          toast.success("Documentation domain saved");
        } else {
          depsRef.current!.addLog("info", "Docs base URL cleared");
          toast.success("Documentation domain cleared");
        }
      } catch (error) {
        console.error("Failed to save docs base URL:", error);
        toastError("Failed to save docs domain");
      }
    },
    [depsRef],
  );

  return {
    systemPrompt,
    setSystemPrompt,
    defaultSystemPrompt,
    setDefaultSystemPrompt,
    docsBaseUrl,
    setDocsBaseUrl,
    editedPrompt,
    setEditedPrompt,
    openSettings,
    handleSettingsSectionChange,
    handleOpenPromptEditor,
    handleSavePrompt,
    handleResetPrompt,
    handleSaveDocsBaseUrl,
  };
}
