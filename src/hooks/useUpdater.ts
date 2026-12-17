import { useState, useEffect, useCallback } from "react";
import { invoke, listen, relaunch } from "../lib/platform";
import { useTelemetry } from "./useTelemetry";

interface UpdateInfo {
  version: string;
  notes: string;
  date: string | null;
}

interface UpdateProgress {
  downloaded: number;
  total: number | null;
}

type UpdateStatus = "idle" | "checking" | "available" | "downloading" | "installed" | "error";

export function useUpdater() {
  const telemetry = useTelemetry();
  const [status, setStatus] = useState<UpdateStatus>("idle");
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [currentVersion, setCurrentVersion] = useState<string>("");

  // Get current version on mount
  useEffect(() => {
    invoke<string>("get_app_version")
      .then(setCurrentVersion)
      .catch((error) => {
        console.error(error);
        void telemetry.trackErrorWithDetails("updater_get_version_failed", error, {
          phase: "startup",
        });
      });
  }, [telemetry]);

  // Listen for download progress
  useEffect(() => {
    const unlisten = listen<UpdateProgress>("update-progress", (event) => {
      setProgress(event.payload);
    });

    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, []);

  // Returns: true = update available, false = up to date, null = check failed.
  // Silent callers can ignore null vs false; visible callers should surface null
  // so a transient network/server failure isn't mis-rendered as "up to date".
  const checkForUpdates = useCallback(async (silent = false): Promise<boolean | null> => {
    setStatus("checking");
    setError(null);

    // Ensure the "checking" status is visible for at least 800ms
    const minDisplayTime = 1500;
    const perfStart = performance.now();
    const startTime = Date.now();

    try {
      const info = await invoke<UpdateInfo | null>("check_for_updates");

      // Wait remaining time if check was too fast
      const elapsed = Date.now() - startTime;
      if (elapsed < minDisplayTime) {
        await new Promise(resolve => setTimeout(resolve, minDisplayTime - elapsed));
      }

      if (info) {
        setUpdateInfo(info);
        setStatus("available");
        void telemetry.trackPerformance(
          "updater_check_for_updates",
          Math.max(0, Math.round(performance.now() - perfStart)),
          { silent, update_available: true }
        );
        return true;
      } else {
        setStatus("idle");
        void telemetry.trackPerformance(
          "updater_check_for_updates",
          Math.max(0, Math.round(performance.now() - perfStart)),
          { silent, update_available: false }
        );
        return false;
      }
    } catch (err) {
      // Wait remaining time if check was too fast
      const elapsed = Date.now() - startTime;
      if (elapsed < minDisplayTime) {
        await new Promise(resolve => setTimeout(resolve, minDisplayTime - elapsed));
      }

      if (!silent) {
        setError(err instanceof Error ? err.message : String(err));
        setStatus("error");
        void telemetry.trackErrorWithDetails("updater_check_failed", err, {
          silent,
          current_version: currentVersion,
        });
      } else {
        setStatus("idle");
        void telemetry.trackWarning(
          "updater_check_failed_silent",
          "Background update check failed",
          {
            current_version: currentVersion,
          }
        );
      }
      void telemetry.trackPerformance(
        "updater_check_for_updates",
        Math.max(0, Math.round(performance.now() - perfStart)),
        { silent, failed: true }
      );
      return silent ? false : null;
    }
  }, [currentVersion, telemetry]);

  const installUpdate = useCallback(async () => {
    console.log("[Updater] Starting update installation...");
    setStatus("downloading");
    setProgress({ downloaded: 0, total: null });
    setError(null);
    const perfStart = performance.now();

    try {
      console.log("[Updater] Invoking install_update command...");
      await invoke("install_update");
      console.log("[Updater] Update installed successfully, ready for restart");
      // Update downloaded and installed successfully - show restart prompt
      setStatus("installed");
      void telemetry.trackPerformance(
        "updater_install_update",
        Math.max(0, Math.round(performance.now() - perfStart)),
        { success: true, target_version: updateInfo?.version ?? "unknown" }
      );
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      console.error("[Updater] Install failed:", errorMessage);
      setError(errorMessage);
      setStatus("error");
      void telemetry.trackErrorWithDetails("updater_install_failed", err, {
        current_version: currentVersion,
        target_version: updateInfo?.version ?? null,
      });
      void telemetry.trackPerformance(
        "updater_install_update",
        Math.max(0, Math.round(performance.now() - perfStart)),
        { success: false, target_version: updateInfo?.version ?? "unknown" }
      );
    }
  }, [currentVersion, telemetry, updateInfo?.version]);

  const restartApp = useCallback(async () => {
    try {
      console.log("[Updater] Relaunching app to apply update...");
      localStorage.setItem("ida_updater_relaunch", "true");
      await relaunch();
    } catch (err) {
      console.error("[Updater] Failed to restart app:", err);
      setError("Failed to restart. Please quit and reopen the app manually.");
      setStatus("error");
      void telemetry.trackErrorWithDetails("updater_restart_failed", err, {
        current_version: currentVersion,
        phase: "post_install",
      });
    }
  }, [currentVersion, telemetry]);

  const dismiss = useCallback(() => {
    setStatus("idle");
    setUpdateInfo(null);
    setProgress(null);
    setError(null);
  }, []);

  return {
    status,
    updateInfo,
    progress,
    error,
    currentVersion,
    checkForUpdates,
    installUpdate,
    restartApp,
    dismiss,
  };
}
