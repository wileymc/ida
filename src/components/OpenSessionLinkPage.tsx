import { useEffect, useMemo, useState } from "react";

type OpenSessionLinkPageProps = {
  cloudId: string;
};

export function OpenSessionLinkPage({ cloudId }: OpenSessionLinkPageProps) {
  const [attempted, setAttempted] = useState(false);
  const deepLink = useMemo(() => `ida-community://session/${cloudId}`, [cloudId]);

  useEffect(() => {
    if (!cloudId) return;
    const timer = window.setTimeout(() => {
      setAttempted(true);
      window.location.assign(deepLink);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [cloudId, deepLink]);

  return (
    <main
      style={{
        minHeight: "100vh",
        display: "grid",
        placeItems: "center",
        padding: "24px",
        background:
          "radial-gradient(circle at 20% 20%, #f5f7ff 0%, #f3f6f8 35%, #edf2f7 100%)",
      }}
    >
      <section
        style={{
          width: "100%",
          maxWidth: "520px",
          borderRadius: "16px",
          padding: "28px",
          background: "#ffffff",
          boxShadow: "0 10px 40px rgba(27, 45, 83, 0.12)",
          border: "1px solid rgba(27, 45, 83, 0.08)",
          fontFamily:
            "ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
        }}
      >
        <h1 style={{ margin: "0 0 12px", fontSize: "1.5rem", color: "#11203a" }}>
          Open Session in Ida
        </h1>
        <p style={{ margin: "0 0 16px", color: "#334155", lineHeight: 1.5 }}>
          This link opens a shared session directly in the Ida desktop app.
        </p>
        <a
          href={deepLink}
          style={{
            display: "inline-block",
            background: "#0b62f5",
            color: "#ffffff",
            textDecoration: "none",
            borderRadius: "10px",
            padding: "11px 16px",
            fontWeight: 600,
          }}
        >
          Open Ida
        </a>
        <p style={{ margin: "16px 0 0", color: "#64748b", fontSize: "0.95rem" }}>
          {attempted
            ? "If nothing happened, click Open Ida again or install the desktop app first."
            : "Prompting your browser to open Ida..."}
        </p>
      </section>
    </main>
  );
}
