import { Children, isValidElement, type ReactNode } from "react";
import { Streamdown } from "streamdown";
import { emailScanText } from "../utils/accountEmailFollowUp";

function visibleText(children: ReactNode): string {
  return Children.toArray(children).map((child): string => {
    if (typeof child === "string" || typeof child === "number") return String(child);
    return isValidElement<{ children?: ReactNode }>(child)
      ? visibleText(child.props.children)
      : "";
  }).join("");
}

export function EmailMarkdown({
  markdown,
  askTexts,
  onOpenLink,
}: {
  markdown: string;
  askTexts: string[];
  onOpenLink: (url: string) => void;
}) {
  return (
    <Streamdown
      className="email-inbox__body"
      mode="static"
      parseIncompleteMarkdown={false}
      controls={false}
      rehypePlugins={[]}
      remarkRehypeOptions={{ allowDangerousHtml: false }}
      components={{
        strong: ({ children }) => <strong>{children}</strong>,
        p: ({ children }) => {
          const normalized = emailScanText(visibleText(children)).trim();
          const isAsk = askTexts.some((ask) => normalized.includes(ask));
          return (
            <p
              className={isAsk ? "email-inbox__body-line--ask" : undefined}
              data-email-ask={isAsk || undefined}
            >
              {children}
            </p>
          );
        },
        a: ({ href, children }) => {
          // Email HTML is untrusted, including destinations reconstructed from Markdown.
          if (!href || !/^(?:https?:\/\/|mailto:|tel:)/i.test(href)) return <>{children}</>;
          return (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => {
                event.preventDefault();
                onOpenLink(href);
              }}
            >
              {children}
            </a>
          );
        },
        // Attached images use the authenticated image loader in the reader.
        img: () => null,
      }}
    >
      {markdown}
    </Streamdown>
  );
}
