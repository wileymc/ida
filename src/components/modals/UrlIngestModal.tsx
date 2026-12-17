import { useState } from "react";
import { FolderSelector } from "../FolderSelector";
import { GlobeIcon, CloseIcon } from "../icons";

type CrawlMode = "auto" | "sitemap" | "recursive";
type UrlIngestMode = "website" | "google-doc";

const CRAWL_MODE_OPTIONS: { value: CrawlMode; label: string; description: string }[] = [
  { value: "auto", label: "Auto (recommended)", description: "Tries sitemap.xml first for faster discovery, falls back to following links." },
  { value: "sitemap", label: "Sitemap only", description: "Uses sitemap.xml to discover all pages. Faster and more complete for sites with sitemaps." },
  { value: "recursive", label: "Recursive links only", description: "Follows links from the start page. Works for any site but may miss pages." },
];

interface UrlIngestModalProps {
  mode?: UrlIngestMode;
  urlToIngest: string;
  setUrlToIngest: (value: string) => void;
  maxPagesToIngest: string;
  setMaxPagesToIngest: (value: string) => void;
  crawlMode?: CrawlMode;
  setCrawlMode?: (value: CrawlMode) => void;
  folder?: string | null;
  setFolder?: (value: string | null) => void;
  isIndexing: boolean;
  onSubmit: () => Promise<void>;
  onClose: () => void;
}

export function UrlIngestModal({
  mode = "website",
  urlToIngest,
  setUrlToIngest,
  maxPagesToIngest,
  setMaxPagesToIngest,
  crawlMode: externalCrawlMode,
  setCrawlMode: externalSetCrawlMode,
  folder: externalFolder,
  setFolder: externalSetFolder,
  isIndexing,
  onSubmit,
  onClose,
}: UrlIngestModalProps) {
  // Use internal state if external props not provided (backward compatibility)
  const [internalCrawlMode, setInternalCrawlMode] = useState<CrawlMode>("auto");
  const [internalFolder, setInternalFolder] = useState<string | null>(null);
  const [showCrawlModeDropdown, setShowCrawlModeDropdown] = useState(false);
  const crawlMode = externalCrawlMode ?? internalCrawlMode;
  const setCrawlMode = externalSetCrawlMode ?? setInternalCrawlMode;
  const folder = externalFolder !== undefined ? externalFolder : internalFolder;
  const setFolder = externalSetFolder ?? setInternalFolder;

  const selectedModeOption = CRAWL_MODE_OPTIONS.find(opt => opt.value === crawlMode) ?? CRAWL_MODE_OPTIONS[0];
  const isGoogleDocMode = mode === "google-doc";

  const handleSelectCrawlMode = (mode: CrawlMode) => {
    setCrawlMode(mode);
    setShowCrawlModeDropdown(false);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSubmit();
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-content modal-content--allow-overflow" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>
            <GlobeIcon width={18} height={18} /> {isGoogleDocMode ? "Index Google Doc" : "Ingest Documentation from URL"}
          </h2>
          <button
            onClick={onClose}
            className="modal-close-btn"
            aria-label="Close"
          >
            <CloseIcon width={18} height={18} />
          </button>
        </div>
        <form onSubmit={handleSubmit} className="paste-form">
          <div className="form-group">
            <label htmlFor="url-input">{isGoogleDocMode ? "Google Doc URL" : "Documentation URL"}</label>
            <input
              id="url-input"
              type="url"
              value={urlToIngest}
              onChange={(e) => setUrlToIngest(e.target.value)}
              placeholder={
                isGoogleDocMode
                  ? "https://docs.google.com/document/d/<doc-id>/edit"
                  : "https://docs.example.com/getting-started"
              }
              className="paste-input"
              autoFocus
            />
            <p className="help-text">
              {isGoogleDocMode
                ? "Enter a Google Doc URL. Ida will export and index the document content directly."
                : "Enter the URL of a documentation site. The crawler will discover and index pages automatically."}
            </p>
          </div>

          {!isGoogleDocMode && (
            <>
              <div className="form-group">
                <label>Discovery Mode</label>
                <div className="folder-selector">
                  <div className="folder-select-wrapper">
                    <button
                      type="button"
                      className="folder-select-button"
                      onClick={() => setShowCrawlModeDropdown(!showCrawlModeDropdown)}
                    >
                      <GlobeIcon width={16} height={16} />
                      <span>{selectedModeOption.label}</span>
                      <span className="dropdown-arrow">{showCrawlModeDropdown ? "▲" : "▼"}</span>
                    </button>

                    {showCrawlModeDropdown && (
                      <div className="folder-dropdown">
                        <div className="folder-dropdown-list">
                          {CRAWL_MODE_OPTIONS.map((option) => (
                            <button
                              key={option.value}
                              type="button"
                              className={`folder-option ${crawlMode === option.value ? "selected" : ""}`}
                              onClick={() => handleSelectCrawlMode(option.value)}
                            >
                              <span className="folder-option-name">{option.label}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
                <p className="help-text">
                  {selectedModeOption.description}
                </p>
              </div>

              <div className="form-group">
                <label htmlFor="max-pages-input">Max Pages to Crawl</label>
                <input
                  id="max-pages-input"
                  type="number"
                  value={maxPagesToIngest}
                  onChange={(e) => setMaxPagesToIngest(e.target.value)}
                  placeholder="100"
                  min="1"
                  max="1000"
                  className="paste-input"
                />
                <p className="help-text">
                  Limit the number of pages to crawl (1-1000). Higher values take
                  longer but index more content.
                </p>
              </div>
            </>
          )}

          <FolderSelector selectedFolder={folder} onFolderChange={setFolder} />

          <div className="modal-footer">
            <button
              type="button"
              onClick={onClose}
              className="btn-secondary btn-cancel"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn-primary"
              disabled={!urlToIngest.trim() || isIndexing}
            >
              {isIndexing
                ? (isGoogleDocMode ? "Indexing..." : "Crawling...")
                : (isGoogleDocMode ? "Index Google Doc" : "Start Crawling")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
