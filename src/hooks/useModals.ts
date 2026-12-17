import { useState } from "react";

export interface ModalStates {
  showTestModal: boolean;
  showSettingsMenu: boolean;
  showTextPasteModal: boolean;
  showUrlIngestModal: boolean;
  showPromptEditor: boolean;
  showShortcutsModal: boolean;
  showInputDeviceDropdown: boolean;
  showVocabularyModal: boolean;
}

export interface ModalActions {
  setShowTestModal: (show: boolean) => void;
  setShowSettingsMenu: (show: boolean) => void;
  setShowTextPasteModal: (show: boolean) => void;
  setShowUrlIngestModal: (show: boolean) => void;
  setShowPromptEditor: (show: boolean) => void;
  setShowShortcutsModal: (show: boolean) => void;
  setShowInputDeviceDropdown: (show: boolean) => void;
  setShowVocabularyModal: (show: boolean) => void;
}

export function useModals() {
  const [showTestModal, setShowTestModal] = useState(false);
  const [showSettingsMenu, setShowSettingsMenu] = useState(false);
  const [showTextPasteModal, setShowTextPasteModal] = useState(false);
  const [showUrlIngestModal, setShowUrlIngestModal] = useState(false);
  const [showPromptEditor, setShowPromptEditor] = useState(false);
  const [showShortcutsModal, setShowShortcutsModal] = useState(false);
  const [showInputDeviceDropdown, setShowInputDeviceDropdown] = useState(false);
  const [showVocabularyModal, setShowVocabularyModal] = useState(false);

  const states: ModalStates = {
    showTestModal,
    showSettingsMenu,
    showTextPasteModal,
    showUrlIngestModal,
    showPromptEditor,
    showShortcutsModal,
    showInputDeviceDropdown,
    showVocabularyModal,
  };

  const actions: ModalActions = {
    setShowTestModal,
    setShowSettingsMenu,
    setShowTextPasteModal,
    setShowUrlIngestModal,
    setShowPromptEditor,
    setShowShortcutsModal,
    setShowInputDeviceDropdown,
    setShowVocabularyModal,
  };

  return { ...states, ...actions };
}
