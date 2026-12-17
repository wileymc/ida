let isPatched = false;

/**
 * Patches window.btoa to accept Unicode input by UTF-8 encoding fallback.
 * Some third-party renderers call btoa with non-Latin1 SVG strings.
 */
export const patchBtoaForUnicode = (): void => {
  if (isPatched || typeof window === "undefined") {
    return;
  }

  const originalBtoa = window.btoa.bind(window);
  window.btoa = (input: string): string => {
    try {
      return originalBtoa(input);
    } catch {
      const bytes = new TextEncoder().encode(input);
      let binary = "";
      const chunkSize = 0x8000;

      for (let i = 0; i < bytes.length; i += chunkSize) {
        const chunk = bytes.subarray(i, i + chunkSize);
        binary += String.fromCharCode(...chunk);
      }

      return originalBtoa(binary);
    }
  };

  isPatched = true;
};
