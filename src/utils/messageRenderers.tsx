import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  defaultRehypePlugins,
  Streamdown,
  type StreamdownProps,
} from "streamdown";

let mermaidLoadPromise: Promise<typeof import("mermaid")["default"]> | null = null;
let mermaidRenderSequence = 0;
const MERMAID_LANGUAGES = new Set(["mermaid", "mmd", "mermaide"]);
const STREAMING_WORD_EXCLUDED_TAGS = new Set([
  "code",
  "math",
  "pre",
  "script",
  "style",
  "svg",
]);

type StreamingHastNode = {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: StreamingHastNode[];
};

/**
 * Wrap streamed prose in stable, word-sized spans. As Streamdown reconciles an
 * expanding Markdown block, existing spans remain mounted and only new words
 * play the resolve animation.
 */
function rehypeStreamingWords() {
  return (tree: StreamingHastNode) => {
    const state: { latestWord: StreamingHastNode | null } = {
      latestWord: null,
    };

    const visit = (node: StreamingHastNode, excluded = false) => {
      if (!node.children) return;

      const excludeChildren =
        excluded ||
        (node.tagName ? STREAMING_WORD_EXCLUDED_TAGS.has(node.tagName) : false) ||
        (Array.isArray(node.properties?.className)
          ? node.properties.className.includes("katex")
          : false);

      const nextChildren: StreamingHastNode[] = [];

      for (const child of node.children) {
        if (
          !excludeChildren &&
          child.type === "text" &&
          typeof child.value === "string"
        ) {
          for (const token of child.value.split(/(\s+)/)) {
            if (!token) continue;

            if (/^\s+$/.test(token)) {
              nextChildren.push({ type: "text", value: token });
              continue;
            }

            const word: StreamingHastNode = {
              type: "element",
              tagName: "span",
              properties: { className: ["streaming-word"] },
              children: [{ type: "text", value: token }],
            };
            state.latestWord = word;
            nextChildren.push(word);
          }
          continue;
        }

        visit(child, excludeChildren);
        nextChildren.push(child);
      }

      node.children = nextChildren;
    };

    visit(tree);

    if (state.latestWord) {
      state.latestWord.properties = {
        ...state.latestWord.properties,
        className: ["streaming-word", "streaming-word--latest"],
      };
    }
  };
}

const streamingRehypePlugins: NonNullable<StreamdownProps["rehypePlugins"]> = [
  ...Object.values(defaultRehypePlugins),
  rehypeStreamingWords,
];

function nextMermaidRenderId(baseId: string) {
  mermaidRenderSequence += 1;
  return `ida-mermaid-${baseId}-${mermaidRenderSequence}`;
}

function getMermaid() {
  if (!mermaidLoadPromise) {
    mermaidLoadPromise = import("mermaid").then((module) => module.default);
  }
  return mermaidLoadPromise;
}

function getMermaidTheme(): "default" | "dark" {
  if (typeof document === "undefined") {
    return "dark";
  }

  const theme = document.documentElement.getAttribute("data-theme")?.toLowerCase() ?? "";
  const lightThemes = new Set(["light", "sunrise", "flatui", "linear-light", "vercel-light"]);
  return lightThemes.has(theme) ? "default" : "dark";
}

function extractTextContent(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(extractTextContent).join("");
  if (
    typeof node === "object" &&
    node !== null &&
    "props" in node &&
    typeof (node as { props?: unknown }).props === "object"
  ) {
    const props = (node as { props: { children?: unknown } }).props;
    if (props?.children) return extractTextContent(props.children);
  }
  return "";
}

function parseCodeLanguage(className?: string): string {
  if (!className) return "";
  const match = className.match(/(?:language|lang)-([A-Za-z0-9_-]+)/i);
  return (match?.[1] ?? "").toLowerCase();
}

function normalizeMermaidMarkdown(content: string): string {
  if (!content.includes("```") && !content.includes("\\`\\`\\`")) {
    return content;
  }

  const unescaped = content.replace(/\\`\\`\\`/g, "```");

  return unescaped.replace(
    /```(?:mermaid|mmd|mermaide)\s*\n([\s\S]*?)```/gi,
    (_match, diagram: string) => `\n\n\`\`\`mermaid\n${diagram.trim()}\n\`\`\`\n\n`,
  );
}

function unwrapNestedMermaidFence(content: string): string | null {
  const match = content.trim().match(/^```(?:mermaid|mmd|mermaide)\s*\n([\s\S]*?)\n```$/i);
  return match?.[1]?.trim() ?? null;
}

function looksLikeMermaidDefinition(content: string): boolean {
  const normalized = content.trim();
  if (!normalized) return false;

  return /^(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram|erDiagram|gantt|pie|journey|mindmap|timeline|gitGraph|requirementDiagram|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment|quadrantChart|xychart-beta|sankey-beta|block-beta|packet-beta|architecture-beta)\b/im.test(
    normalized,
  );
}

function resolveMermaidDefinition(language: string, content: string): string | null {
  const trimmed = content.trim();
  if (!trimmed) return null;

  if (MERMAID_LANGUAGES.has(language)) {
    return trimmed;
  }

  const nested = unwrapNestedMermaidFence(trimmed);
  if (nested) return nested;

  if (!language && looksLikeMermaidDefinition(trimmed)) {
    return trimmed;
  }

  return null;
}

function normalizeMermaidSvgForDisplay(svgMarkup: string): string {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(svgMarkup, "image/svg+xml");
    const svg = doc.querySelector("svg");
    if (!svg) return svgMarkup;

    const styleValue = svg.getAttribute("style") ?? "";
    if (styleValue) {
      const filtered = styleValue
        .split(";")
        .map((rule) => rule.trim())
        .filter(Boolean)
        .filter((rule) => {
          const [property] = rule.split(":");
          const key = property?.trim().toLowerCase();
          return key !== "width" && key !== "height";
        })
        .join("; ");

      if (filtered) {
        svg.setAttribute("style", filtered);
      } else {
        svg.removeAttribute("style");
      }
    }

    if (typeof document !== "undefined") {
      const host = document.createElement("div");
      host.style.position = "fixed";
      host.style.left = "-10000px";
      host.style.top = "-10000px";
      host.style.visibility = "hidden";
      host.style.pointerEvents = "none";
      host.style.width = "0";
      host.style.height = "0";
      host.style.overflow = "hidden";
      host.innerHTML = new XMLSerializer().serializeToString(svg);
      document.body.appendChild(host);

      try {
        const renderedSvg = host.querySelector("svg") as SVGSVGElement | null;
        if (renderedSvg) {
          const graphics = renderedSvg.querySelectorAll<SVGGraphicsElement>(
            "g, path, rect, circle, ellipse, polygon, polyline, line, text",
          );

          let minX = Number.POSITIVE_INFINITY;
          let minY = Number.POSITIVE_INFINITY;
          let maxX = Number.NEGATIVE_INFINITY;
          let maxY = Number.NEGATIVE_INFINITY;
          let hasBounds = false;

          for (const graphic of graphics) {
            if (typeof graphic.getBBox !== "function") continue;
            try {
              const box = graphic.getBBox();
              if (!Number.isFinite(box.width) || !Number.isFinite(box.height)) continue;
              if (box.width <= 0 || box.height <= 0) continue;

              minX = Math.min(minX, box.x);
              minY = Math.min(minY, box.y);
              maxX = Math.max(maxX, box.x + box.width);
              maxY = Math.max(maxY, box.y + box.height);
              hasBounds = true;
            } catch {
            }
          }

          if (hasBounds) {
            const padding = 4;
            const x = minX - padding;
            const y = minY - padding;
            const width = Math.max(1, maxX - minX + padding * 2);
            const height = Math.max(1, maxY - minY + padding * 2);

            renderedSvg.setAttribute("viewBox", `${x} ${y} ${width} ${height}`);
            renderedSvg.setAttribute("width", `${Math.round(width)}`);
            renderedSvg.setAttribute("height", `${Math.round(height)}`);
            renderedSvg.setAttribute("preserveAspectRatio", "xMidYMid meet");
            return new XMLSerializer().serializeToString(renderedSvg);
          }
        }
      } finally {
        host.remove();
      }
    }

    // Ensure center anchoring even when bbox normalization is unavailable.
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");

    return new XMLSerializer().serializeToString(svg);
  } catch {
    return svgMarkup;
  }
}

// Animated copy button component for code blocks
function CodeCopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      console.error("Failed to copy:", err);
    }
  };

  return (
    <button onClick={handleCopy} title="Copy" type="button">
      {copied ? (
        <svg
          width={13}
          height={13}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          style={{ color: 'var(--accent-color)' }}
        >
          <polyline points="20 6 9 17 4 12" />
        </svg>
      ) : (
        <svg
          width={13}
          height={13}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="9" y="9" width="13" height="13" rx="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </svg>
      )}
    </button>
  );
}

function MermaidBlock({ definition }: { definition: string }) {
  const [error, setError] = useState<string | null>(null);
  const [mermaidTheme, setMermaidTheme] = useState<"default" | "dark">(() => getMermaidTheme());
  const containerRef = useRef<HTMLDivElement | null>(null);
  const renderRequestRef = useRef(0);
  const lastRenderedDefRef = useRef<string | null>(null);
  const lastRenderedThemeRef = useRef<"default" | "dark" | null>(null);
  const rawId = useId();
  const renderId = useMemo(() => rawId.replaceAll(":", ""), [rawId]);

  useEffect(() => {
    if (typeof document === "undefined") return;

    const root = document.documentElement;
    const observer = new MutationObserver(() => {
      setMermaidTheme(getMermaidTheme());
    });

    observer.observe(root, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });

    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const normalized = definition.trim();

    // Skip re-render if definition and theme haven't changed
    if (
      lastRenderedDefRef.current === normalized &&
      lastRenderedThemeRef.current === mermaidTheme
    ) {
      return;
    }

    let cancelled = false;

    const renderDiagram = async () => {
      const requestId = renderRequestRef.current + 1;
      renderRequestRef.current = requestId;

      setError(null);

      try {
        const mermaid = await getMermaid();
        if (cancelled || renderRequestRef.current !== requestId) return;

        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: mermaidTheme,
          themeVariables: { background: "transparent" },
          flowchart: {
            useMaxWidth: false,
            htmlLabels: false,
          },
        });

        if (!normalized) {
          setError("Mermaid diagram is empty");
          return;
        }

        await mermaid.parse(normalized, { suppressErrors: false });
        if (cancelled || renderRequestRef.current !== requestId) return;

        const { svg, bindFunctions } = await mermaid.render(
          nextMermaidRenderId(renderId),
          normalized,
        );
        if (cancelled || renderRequestRef.current !== requestId) return;

        if (containerRef.current) {
          containerRef.current.replaceChildren();
          containerRef.current.innerHTML = normalizeMermaidSvgForDisplay(svg);
          bindFunctions?.(containerRef.current);
        }

        lastRenderedDefRef.current = normalized;
        lastRenderedThemeRef.current = mermaidTheme;
      } catch (err) {
        if (cancelled || renderRequestRef.current !== requestId) return;
        setError(err instanceof Error ? err.message : "Unable to render mermaid diagram");
      }
    };

    renderDiagram();

    return () => {
      cancelled = true;
    };
  }, [definition, mermaidTheme, renderId]);

  if (error) {
    return (
      <div
        className="my-3 w-full overflow-hidden rounded-lg bg-[var(--code-bg)]"
        data-language="mermaid"
        data-streamdown="code-block"
      >
        <div className="px-3 py-1 text-[11px] text-[var(--text-tertiary)] opacity-80">
          {error || "Unable to render mermaid diagram"}
        </div>
        <pre
          className="px-3 pb-3 pt-1 text-xs overflow-x-auto"
          data-streamdown="code-block-body"
          data-language="mermaid"
        >
          <code className="font-mono text-xs leading-relaxed whitespace-pre-wrap text-[var(--code-text)]">
            {definition}
          </code>
        </pre>
      </div>
    );
  }

  return (
    <div className="markdown-mermaid" data-streamdown="mermaid-block">
      <div className="markdown-mermaid__body">
        <div ref={containerRef} className="markdown-mermaid__diagram" />
      </div>
    </div>
  );
}

// Custom components to render markdown code blocks with custom styling
const customComponents: StreamdownProps["components"] = {
  pre: ({ children }) => {
    return <Fragment>{children}</Fragment>;
  },

  // Override code rendering to provide custom UI and Mermaid support
  code: ({ children, className, node, ...props }) => {
    const codeContent = extractTextContent(children);
    const language = parseCodeLanguage(className);
    const mermaidDefinition = resolveMermaidDefinition(language, codeContent);

    const hasLineBreak = codeContent.includes("\n");
    const hasBlockPosition =
      typeof node?.position?.start?.line === "number" &&
      typeof node?.position?.end?.line === "number";
    const isInlineByPosition = hasBlockPosition
      ? node.position!.start.line === node.position!.end.line
      : false;
    const isInline = !mermaidDefinition && !language && !hasLineBreak && isInlineByPosition;

    if (isInline) {
      return (
        <code
          className={`rounded bg-muted px-1.5 py-0.5 font-mono text-sm ${className || ""}`}
          data-streamdown="inline-code"
          {...props}
        >
          {children}
        </code>
      );
    }

    if (mermaidDefinition) {
      return <MermaidBlock definition={mermaidDefinition} />;
    }

    // Render as a styled code block with language header
    return (
      <div
        className="my-3 w-full overflow-hidden rounded-lg bg-[var(--code-bg)]"
        data-language={language}
        data-streamdown="code-block"
      >
        <div
          className="flex items-center justify-between px-3 py-1.5 text-[11px] text-[var(--text-tertiary)]"
          data-streamdown="code-block-header"
        >
          <span className="font-mono lowercase opacity-60">{language || "code"}</span>
          <CodeCopyButton text={codeContent} />
        </div>
        <pre
          className="px-3 pb-3 pt-0 text-xs overflow-x-auto"
          data-streamdown="code-block-body"
          data-language={language}
        >
          <code className="font-mono text-xs leading-relaxed whitespace-pre-wrap text-[var(--code-text)]">
            {codeContent}
          </code>
        </pre>
      </div>
    );
  },
};

// Helper function to render text with clickable URLs and markdown
export function renderMessageWithLinks(
  content: string,
  _onSourcesExtracted?: (sources: Array<{ url: string; title: string }>) => void,
  isStreaming = false,
) {
  const normalizedContent = normalizeMermaidMarkdown(content);

  return (
    <div
      className={`markdown-content${isStreaming ? " markdown-content--streaming" : ""}`}
      aria-live={isStreaming ? "polite" : undefined}
    >
      <Streamdown
        components={customComponents}
        mode={isStreaming ? "streaming" : "static"}
        isAnimating={isStreaming}
        rehypePlugins={isStreaming ? streamingRehypePlugins : undefined}
      >
        {normalizedContent}
      </Streamdown>
    </div>
  );
}

export function renderTranscriptionWithSpeakers(text: string) {
  const lines = text.split("\n");
  return lines.map((line, index) => {
    const speakerMatch = line.match(/^\[([^\]]+)\]\s*:?\s*/);

    if (speakerMatch) {
      const speaker = speakerMatch[1].trim();
      const content = line.substring(speakerMatch[0].length).trim();
      return (
        <div key={index}>
          <span className="speaker-label">{speaker}</span>
          {content && <span> {content}</span>}
        </div>
      );
    }

    return <div key={index}>{line}</div>;
  });
}
