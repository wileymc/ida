import { useState } from "react";

export function useAudioCapture() {
  const [isCapturing, setIsCapturing] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [inputDeviceLevel, setInputDeviceLevel] = useState(0);
  const [inputDeviceName, setInputDeviceName] = useState("Loading...");
  const [_audioSource, setAudioSource] = useState("Unknown");
  const [testMode, setTestMode] = useState(false);

  return {
    isCapturing,
    setIsCapturing,
    audioLevel,
    setAudioLevel,
    inputDeviceLevel,
    setInputDeviceLevel,
    inputDeviceName,
    setInputDeviceName,
    audioSource: _audioSource,
    setAudioSource,
    testMode,
    setTestMode,
  };
}
