import { useState, useCallback } from "react";

/**
 * Centralises all top-level modal visibility state that was previously
 * scattered as individual `useState(false)` calls inside App.tsx.
 */
export function useAppModals() {
  const [showTestModal, setShowTestModal] = useState(false);
  const [showTextPasteModal, setShowTextPasteModal] = useState(false);
  const [showUrlIngestModal, setShowUrlIngestModal] = useState(false);
  const [showShortcutsModal, setShowShortcutsModal] = useState(false);
  const [showSubscriptionModal, setShowSubscriptionModal] = useState(false);
  const [showBugReportModal, setShowBugReportModal] = useState(false);
  const [showNewSessionModal, setShowNewSessionModal] = useState(false);
  const [showNewTaskModal, setShowNewTaskModal] = useState(false);
  const [showSearchModal, setShowSearchModal] = useState(false);
  const [showCreateWorkspaceSplash, setShowCreateWorkspaceSplash] = useState(false);

  /** Close every modal at once (e.g. on Escape or route change). */
  const closeAllModals = useCallback(() => {
    setShowTestModal(false);
    setShowTextPasteModal(false);
    setShowUrlIngestModal(false);
    setShowShortcutsModal(false);
    setShowSubscriptionModal(false);
    setShowBugReportModal(false);
    setShowNewSessionModal(false);
    setShowNewTaskModal(false);
    setShowSearchModal(false);
    setShowCreateWorkspaceSplash(false);
  }, []);

  return {
    showTestModal,
    setShowTestModal,
    showTextPasteModal,
    setShowTextPasteModal,
    showUrlIngestModal,
    setShowUrlIngestModal,
    showShortcutsModal,
    setShowShortcutsModal,
    showSubscriptionModal,
    setShowSubscriptionModal,
    showBugReportModal,
    setShowBugReportModal,
    showNewSessionModal,
    setShowNewSessionModal,
    showNewTaskModal,
    setShowNewTaskModal,
    showSearchModal,
    setShowSearchModal,
    showCreateWorkspaceSplash,
    setShowCreateWorkspaceSplash,
    closeAllModals,
  };
}
