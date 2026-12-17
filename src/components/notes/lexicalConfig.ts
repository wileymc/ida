import { HeadingNode, QuoteNode } from "@lexical/rich-text";
import { ListItemNode, ListNode } from "@lexical/list";
import { CodeNode, CodeHighlightNode } from "@lexical/code";
import { LinkNode, AutoLinkNode } from "@lexical/link";
import { $getRoot, $isElementNode, type LexicalNode } from "lexical";
import {
  $convertFromMarkdownString,
  $convertToMarkdownString,
  CHECK_LIST,
  TRANSFORMERS,
  UNORDERED_LIST,
  type ElementTransformer,
  type Transformer,
} from "@lexical/markdown";
import { $createImageNode, $isImageNode, ImageNode } from "./ImageNode";
import { MermaidNode } from "./MermaidNode";

export const editorNodes = [
  HeadingNode,
  QuoteNode,
  ListNode,
  ListItemNode,
  CodeNode,
  CodeHighlightNode,
  LinkNode,
  AutoLinkNode,
  ImageNode,
  MermaidNode,
];

export const notesEditorTheme = {
  paragraph: "notes-paragraph",
  quote: "notes-quote",
  text: {
    bold: "notes-text-bold",
    italic: "notes-text-italic",
    underline: "notes-text-underline",
    strikethrough: "notes-text-strikethrough",
    code: "notes-text-code",
  },
  list: {
    nested: {
      listitem: "notes-nested-listitem",
    },
    ol: "notes-list-ol",
    ul: "notes-list-ul",
    listitem: "notes-listitem",
    listitemChecked: "notes-listitem-checked",
    listitemUnchecked: "notes-listitem-unchecked",
  },
  link: "notes-link",
  code: "notes-code",
  codeHighlight: {
    atrule: "notes-token-atrule",
    attr: "notes-token-attr",
    boolean: "notes-token-boolean",
    builtin: "notes-token-builtin",
    cdata: "notes-token-cdata",
    char: "notes-token-char",
    class: "notes-token-class",
    "class-name": "notes-token-class-name",
    comment: "notes-token-comment",
    constant: "notes-token-constant",
    deleted: "notes-token-deleted",
    doctype: "notes-token-doctype",
    entity: "notes-token-entity",
    function: "notes-token-function",
    important: "notes-token-important",
    inserted: "notes-token-inserted",
    keyword: "notes-token-keyword",
    namespace: "notes-token-namespace",
    number: "notes-token-number",
    operator: "notes-token-operator",
    prolog: "notes-token-prolog",
    property: "notes-token-property",
    punctuation: "notes-token-punctuation",
    regex: "notes-token-regex",
    selector: "notes-token-selector",
    string: "notes-token-string",
    symbol: "notes-token-symbol",
    tag: "notes-token-tag",
    url: "notes-token-url",
    variable: "notes-token-variable",
  },
  heading: {
    h1: "notes-h1",
    h2: "notes-h2",
    h3: "notes-h3",
  },
};

export function onEditorError(error: Error) {
  console.error("Lexical Error:", error);
}

const IMAGE_TRANSFORMER: ElementTransformer = {
  dependencies: [ImageNode],
  export: (node: LexicalNode) => {
    if (!$isImageNode(node)) return null;
    const src = (node as InstanceType<typeof ImageNode>).__src;
    const alt = (node as InstanceType<typeof ImageNode>).__altText;
    return `![${alt}](${src})`;
  },
  regExp: /^!\[([^\]]*)\]\(([^)]+)\)\s*$/,
  replace: (parentNode, _children, match) => {
    const alt = match[1] ?? "";
    const src = match[2] ?? "";
    const imageNode = $createImageNode({ src, altText: alt });
    parentNode.replace(imageNode);
  },
  type: "element",
};

function buildMarkdownTransformers(): Array<Transformer> {
  const base = [...TRANSFORMERS];
  const unorderedIndex = base.indexOf(UNORDERED_LIST);
  const checkIndex = base.indexOf(CHECK_LIST);

  let result: Array<Transformer>;

  if (unorderedIndex === -1) {
    result = checkIndex === -1 ? [CHECK_LIST, ...base] : base;
  } else if (checkIndex === -1) {
    result = [
      ...base.slice(0, unorderedIndex),
      CHECK_LIST,
      ...base.slice(unorderedIndex),
    ];
  } else if (checkIndex > unorderedIndex) {
    const withoutCheck = base.filter((transformer) => transformer !== CHECK_LIST);
    const newUnorderedIndex = withoutCheck.indexOf(UNORDERED_LIST);
    result = [
      ...withoutCheck.slice(0, newUnorderedIndex),
      CHECK_LIST,
      ...withoutCheck.slice(newUnorderedIndex),
    ];
  } else {
    result = base;
  }

  // Add image transformer at the front so it's checked before generic element rules
  return [IMAGE_TRANSFORMER, ...result];
}

export const MARKDOWN_TRANSFORMERS = buildMarkdownTransformers();
export const MARKDOWN_SHORTCUT_TRANSFORMERS = MARKDOWN_TRANSFORMERS;

export function convertFromMarkdown(markdown: string) {
  $convertFromMarkdownString(
    normalizeTemplateLiteralFences(markdown),
    MARKDOWN_TRANSFORMERS,
    undefined,
    true,
    false,
  );
}

export function convertToMarkdown(): string {
  return $convertToMarkdownString(MARKDOWN_TRANSFORMERS, undefined, true);
}

export function hasMeaningfulEditorContent(): boolean {
  const root = $getRoot();
  if (root.getTextContent().trim().length > 0) {
    return true;
  }

  return root.getChildren().some((node) => {
    if (node.getType() === "paragraph") {
      return $isElementNode(node) && node.getChildrenSize() > 0;
    }
    return true;
  });
}

function normalizeTemplateLiteralFences(markdown: string): string {
  // Accept escaped backtick fences (\`\`\`) so template-literal style markdown
  // can still be parsed as fenced code blocks by editor markdown handlers.
  return markdown
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      const match = trimmed.match(/^(?:\\`){3}\s*([A-Za-z0-9_-]+)?\s*$/);
      if (!match) return line;

      const leadingWhitespace = line.slice(0, line.length - line.trimStart().length);
      const language = match[1] ? ` ${match[1]}` : "";
      return `${leadingWhitespace}\`\`\`${language}`;
    })
    .join("\n");
}

const LIST_MARKER = /^([-*+]|\d+\.)[ \t]+/;
const CHECKBOX_MARKER = /^[ \t]*\[([ x]?)\](?:[ \t]+|$)/im;

type MarkdownListItem = {
  indent: number;
  type: "ul" | "ol" | "check";
  checked: boolean;
  label: string;
};

function parseListItem(line: string): MarkdownListItem | null {
  const content = line.trimStart();
  const marker = content.match(LIST_MARKER);
  const label = marker ? content.slice(marker[0].length) : content;
  const checkbox = label.match(CHECKBOX_MARKER);
  if (!marker && !checkbox) return null;

  const listTag = marker?.[1].endsWith(".") ? "ol" : "ul";
  return {
    indent: line.length - content.length,
    type: checkbox ? "check" : listTag,
    checked: checkbox?.[1].toLowerCase() === "x",
    label: checkbox ? label.slice(checkbox[0].length) : label,
  };
}

// Lexical stores the list type on the parent, so a run of tasks needs its own list.
function appendMarkdownList(
  lines: string[],
  start: number,
  first: MarkdownListItem,
  html: string[],
): number {
  const tag = first.type === "ol" ? "ol" : "ul";
  html.push(first.type === "check" ? '<ul class="contains-task-list">' : `<${tag}>`);
  let index = start;
  let item: MarkdownListItem | null = first;

  while (item && item.indent === first.indent && item.type === first.type) {
    if (item.type === "check") {
      const checked = item.checked ? " checked" : "";
      html.push(`<li class="task-list-item"><input type="checkbox" disabled${checked}>`);
    } else {
      html.push("<li>");
    }
    html.push(processInlineMarkdown(item.label));
    index++;

    while (index < lines.length) {
      const line = lines[index];
      const content = line.trimStart();
      if (!content || line.length - content.length <= first.indent || content.startsWith("```")) break;
      const nested = parseListItem(line);
      if (nested) {
        index = appendMarkdownList(lines, index, nested, html);
      } else {
        html.push("<br>", processInlineMarkdown(content));
        index++;
      }
    }

    html.push("</li>");
    item = index < lines.length ? parseListItem(lines[index]) : null;
  }

  html.push(`</${tag}>`);
  return index;
}

// Convert markdown to HTML for paste handling
export function markdownToHtml(markdown: string): string {
  const lines = normalizeTemplateLiteralFences(markdown).split(/\r?\n/);
  const htmlParts: string[] = [];
  let inCodeBlock = false;
  let codeContent: string[] = [];
  let codeLanguage = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Handle code blocks
    if (line.trim().startsWith('```')) {
      if (inCodeBlock) {
        const languageClass = codeLanguage ? ` class="language-${escapeHtml(codeLanguage)}"` : "";
        htmlParts.push(`<pre><code${languageClass}>${codeContent.join('\n')}</code></pre>`);
        codeContent = [];
        inCodeBlock = false;
        codeLanguage = "";
      } else {
        const fenceMatch = line.trim().match(/^```\s*([A-Za-z0-9_-]+)?\s*$/);
        codeLanguage = fenceMatch?.[1]?.toLowerCase() ?? "";
        inCodeBlock = true;
      }
      continue;
    }

    if (inCodeBlock) {
      codeContent.push(escapeHtml(line));
      continue;
    }

    // Handle headings
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      htmlParts.push(`<h${level}>${processInlineMarkdown(headingMatch[2])}</h${level}>`);
      continue;
    }

    const listItem = parseListItem(line);
    if (listItem) {
      i = appendMarkdownList(lines, i, listItem, htmlParts) - 1;
      continue;
    }

    // Handle blockquotes
    const quoteMatch = line.match(/^>\s*(.*)$/);
    if (quoteMatch) {
      htmlParts.push(`<blockquote>${processInlineMarkdown(quoteMatch[1])}</blockquote>`);
      continue;
    }

    // Handle horizontal rules
    if (/^[-*_]{3,}\s*$/.test(line.trim())) {
      htmlParts.push('<hr>');
      continue;
    }

    // Block-level image: ![alt](url) on its own line
    const imageMatch = line.trim().match(/^!\[([^\]]*)\]\(([^)]+)\)\s*$/);
    if (imageMatch) {
      const escapedSrc = escapeHtml(imageMatch[2]);
      const escapedAlt = escapeHtml(imageMatch[1]);
      htmlParts.push(`<p><img src="${escapedSrc}" alt="${escapedAlt}" style="max-width:100%;border-radius:6px;" /></p>`);
      continue;
    }

    // Regular paragraph
    if (line.trim()) {
      htmlParts.push(`<p>${processInlineMarkdown(line)}</p>`);
    }
  }

  // Close any open code block
  if (inCodeBlock && codeContent.length > 0) {
    const languageClass = codeLanguage ? ` class="language-${escapeHtml(codeLanguage)}"` : "";
    htmlParts.push(`<pre><code${languageClass}>${codeContent.join('\n')}</code></pre>`);
  }

  return htmlParts.join('');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function sanitizeMarkdownUrl(value: string, image: boolean): string | null {
  const normalized = value.trim();
  if (!normalized || /[\u0000-\u001f\u007f]/.test(normalized)) {
    return null;
  }

  if (image) {
    return /^(?:https?:\/\/|\/[^/]|data:image\/(?:png|jpeg|gif|webp|avif);base64,)/i.test(normalized)
      ? normalized
      : null;
  }

  return /^(?:https?:\/\/|mailto:|\/[^/]|#)/i.test(normalized) ? normalized : null;
}

function processInlineMarkdown(text: string): string {
  // Escape the complete input before introducing the small set of HTML tags
  // produced by this formatter. This keeps raw tags and event handlers inert.
  let result = escapeHtml(text);

  // Images: ![alt](url) — must come before links to avoid partial match
  result = result.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_match, alt: string, src: string) => {
    const safeSrc = sanitizeMarkdownUrl(src, true);
    return safeSrc
      ? `<img src="${safeSrc}" alt="${alt}" style="max-width:100%;border-radius:6px;" />`
      : alt;
  });

  // Bold: **text** or __text__
  result = result.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  result = result.replace(/__([^_]+)__/g, '<strong>$1</strong>');

  // Italic: *text* or _text_
  result = result.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  result = result.replace(/(?<![_\w])_([^_]+)_(?![_\w])/g, '<em>$1</em>');

  // Strikethrough: ~~text~~
  result = result.replace(/~~([^~]+)~~/g, '<s>$1</s>');

  // Inline code: `code`
  result = result.replace(/`([^`]+)`/g, '<code>$1</code>');

  // Links: [text](url)
  result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, label: string, href: string) => {
    const safeHref = sanitizeMarkdownUrl(href, false);
    return safeHref ? `<a href="${safeHref}">${label}</a>` : label;
  });

  return result;
}

const MARKDOWN_BLOCK_PATTERN = /(^#{1,6}\s)|(^\s*([-*+]\s|\d+\.\s))|(^\s*>\s)|(^\s*```)|(^\s*[-*_]{3,}\s*$)/m;
const MARKDOWN_INLINE_PATTERN = /(\[[^\]]+\]\([^\)]+\))|(\*\*[^*]+\*\*)|(__[^_]+__)|(_[^_]+_)|(`[^`]+`)|(\~\~[^~]+\~\~)/m;
const MARKDOWN_TABLE_PATTERN = /^\s*\|.+\|\s*$/m;

export function isLikelyMarkdown(text: string): boolean {
  const trimmed = normalizeTemplateLiteralFences(text).trim();
  if (!trimmed) return false;

  return (
    MARKDOWN_BLOCK_PATTERN.test(trimmed) ||
    CHECKBOX_MARKER.test(trimmed) ||
    MARKDOWN_INLINE_PATTERN.test(trimmed) ||
    MARKDOWN_TABLE_PATTERN.test(trimmed)
  );
}
