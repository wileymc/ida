import React, {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
} from "react";
import { invoke, listen, openUrl, askDialog } from "../lib/platform";
import { toast } from "sonner";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useQueryClient } from "@tanstack/react-query";
import { toastError } from "../utils/toastUtils";
import { queryKeys } from "../lib/queryClient";
import { useVaultSourcesQuery } from "../hooks/queries/useVaultsQuery";
import {
  DocumentationSource,
  DeleteSourceResult,
  DocumentChunk,
  VaultSearchResult,
  PendingSource,
  RefreshCheckResult,
  CloudSourceSummary,
  CloudVaultInfo,
  SourceDownloadResult,
} from "../types";
import {
  FolderIcon,
  GlobeIcon,
  ClipboardIcon,
  RefreshIcon,
  TrashIcon,
  CloudIcon,
  SearchIcon,
  InboxIcon,
  ChunksIcon,
  ArrowLeftIcon,
  DownloadIcon,
  ExternalLinkIcon,
  GoogleDocsIcon,
  PlusIcon,
  FileIcon,
  CheckIcon,
  EyeIcon,
  EyeOffIcon,
  ChevronDownIcon,
} from "./icons";
import { PresenceAvatars } from "./PresenceAvatars";
import { HeaderActionButton } from "./HeaderActionButton";
import { HeaderActionRow } from "./HeaderActionRow";
import { HeaderSearch } from "./HeaderSearch";
import { LuPlus } from "react-icons/lu";
import { useVaults } from "../hooks/useVaults";
import "./SourcesPanel.css";

interface SourcesPanelProps {
  onBack: () => void;
  onAddUrl: (vaultId: string) => void;
  onAddGoogleDoc: (vaultId: string) => void;
  onAddFolder: (vaultId: string) => void;
  onAddPaste: (vaultId: string) => void;
  docsBaseUrl?: string;
  onOpenDocsSettings?: () => void;
}

export const SourcesPanel: React.FC<SourcesPanelProps> = ({
  onBack: _onBack,
  onAddUrl,
  onAddGoogleDoc,
  onAddFolder,
  onAddPaste,
  docsBaseUrl,
  onOpenDocsSettings,
}) => {
  const queryClient = useQueryClient();
  const [refreshingSourceId, setRefreshingSourceId] = useState<string | null>(
    null
  );
  const [deletingSourceId, setDeletingSourceId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [cloudSources, setCloudSources] = useState<CloudSourceSummary[]>([]);
  const [cloudSourcesError, setCloudSourcesError] = useState<string | null>(null);
  const [isLoadingCloudSources, setIsLoadingCloudSources] = useState(false);
  const [downloadingSourceIds, setDownloadingSourceIds] = useState<Set<string>>(
    new Set()
  );

  // Full-text search results state
  const [searchResults, setSearchResults] = useState<VaultSearchResult[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const searchDebounceRef = useRef<NodeJS.Timeout | null>(null);

  // Pending indexing state
  const [pendingSources, setPendingSources] = useState<PendingSource[]>([]);
  const [resumingSourceId, setResumingSourceId] = useState<string | null>(null);

  // Track which sources need refresh (source_id -> RefreshCheckResult)
  const [sourcesNeedingRefresh, setSourcesNeedingRefresh] = useState<
    Map<string, RefreshCheckResult>
  >(new Map());
  const refreshCheckInProgress = useRef<Set<string>>(new Set());

  // Detail view state
  const [selectedSource, setSelectedSource] =
    useState<DocumentationSource | null>(null);
  const selectedSourceIdRef = useRef<string | null>(null);
  const [sourceChunks, setSourceChunks] = useState<DocumentChunk[]>([]);
  const [isLoadingChunks, setIsLoadingChunks] = useState(false);

  // File tree state (for large sources)
  interface FileTreeNode {
    name: string;
    fullPath: string; // Full path for files, empty string for folders
    isFile: boolean;
    chunkCount: number;
    children: Map<string, FileTreeNode>;
  }
  const [fileTreeRoot, setFileTreeRoot] = useState<FileTreeNode | null>(null);
  const [isLoadingFileTree, setIsLoadingFileTree] = useState(false);
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(new Set());
  const [fileChunks, setFileChunks] = useState<Record<string, DocumentChunk[]>>(
    {}
  );
  const [loadingFile, setLoadingFile] = useState<string | null>(null);
  const [deletingPath, setDeletingPath] = useState<string | null>(null);
  const [drawerSearchQuery, setDrawerSearchQuery] = useState<string>("");

  // Excluded paths state - paths excluded from recommendations and chat
  const [excludedPaths, setExcludedPaths] = useState<Set<string>>(new Set());
  const [togglingExclusion, setTogglingExclusion] = useState<string | null>(null);

  // Build a tree structure from flat file paths or URLs
  const buildFileTree = useCallback(
    (
      files: { path: string; count: number }[],
      basePath: string | null,
      isUrlSource: boolean = false
    ): FileTreeNode => {
      const root: FileTreeNode = {
        name: "root",
        fullPath: "",
        isFile: false,
        chunkCount: 0,
        children: new Map(),
      };

      for (const file of files) {
        let parts: string[];

        if (isUrlSource) {
          // For URL sources, parse URL and extract path segments
          try {
            const parsed = new URL(file.path);
            // Decode URL components for display
            parts = parsed.pathname
              .split('/')
              .filter(p => p)
              .map(p => {
                try {
                  return decodeURIComponent(p);
                } catch {
                  return p;
                }
              });
            // If no path segments, use the host or a default name
            if (parts.length === 0) {
              parts = [parsed.host || 'Home'];
            }
          } catch {
            // Fallback for invalid URLs
            parts = file.path.split('/').filter(p => p && !p.includes(':'));
            if (parts.length === 0) {
              parts = [file.path || 'unknown'];
            }
          }
        } else {
          // For file paths, use existing logic
          let relativePath = file.path;
          if (basePath) {
            const normalizedBase = basePath
              .replace(/\\/g, "/")
              .replace(/\/$/, "");
            const normalizedPath = file.path.replace(/\\/g, "/");
            if (normalizedPath.startsWith(normalizedBase)) {
              relativePath = normalizedPath
                .slice(normalizedBase.length)
                .replace(/^\//, "");
            }
          }

          // If relativePath is empty, use the filename or full path
          if (!relativePath) {
            const normalizedPath = file.path.replace(/\\/g, "/");
            const lastSlash = normalizedPath.lastIndexOf("/");
            relativePath =
              lastSlash >= 0
                ? normalizedPath.slice(lastSlash + 1)
                : normalizedPath;
            if (!relativePath) {
              relativePath = file.path || "unknown";
            }
          }

          parts = relativePath.split("/").filter((p) => p);
          if (parts.length === 0) {
            parts.push(file.path || "unknown");
          }
        }

        let current = root;
        let currentRelativePath = "";

        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          const isFile = i === parts.length - 1;
          currentRelativePath = currentRelativePath
            ? `${currentRelativePath}/${part}`
            : part;

          if (!current.children.has(part)) {
            current.children.set(part, {
              name: part,
              fullPath: isFile ? file.path : `folder:${currentRelativePath}`,
              isFile,
              chunkCount: isFile ? file.count : 0,
              children: new Map(),
            });
          }

          const child = current.children.get(part)!;
          if (!isFile) {
            child.chunkCount += file.count;
          }
          current = child;
        }

        root.chunkCount += file.count;
      }

      return root;
    },
    []
  );

  // Vault state
  const { vaults, workspaceConfig } = useVaults();
  const [showAddMenu, setShowAddMenu] = useState(false);

  const activeVaultId = useMemo(() => {
    const activeVaults = workspaceConfig?.active_vaults ?? [];
    if (activeVaults.length > 0) {
      // Match backend primary vault selection: lowest priority wins.
      const primary = [...activeVaults].sort(
        (a, b) => a.priority - b.priority
      )[0];
      if (primary?.vault_id) {
        return primary.vault_id;
      }
    }

    return vaults[0]?.id ?? null;
  }, [workspaceConfig?.active_vaults, vaults]);
  const activeVault =
    (activeVaultId ? vaults.find((vault) => vault.id === activeVaultId) : undefined) ??
    vaults[0];

  // Use TanStack Query for sources - provides automatic caching and refetching
  const sourcesQuery = useVaultSourcesQuery(activeVaultId);
  const sources = sourcesQuery.data ?? [];
  const isLoading = sourcesQuery.isLoading;

  interface DisplaySource extends DocumentationSource {
    cloud_only?: boolean;
  }

  const fetchCloudSources = useCallback(async () => {
    if (!activeVaultId) {
      setCloudSources([]);
      return;
    }

    try {
      setIsLoadingCloudSources(true);
      const result = await invoke<CloudSourceSummary[]>(
        "list_cloud_vault_sources",
        {
          vaultId: activeVaultId,
        }
      );
      setCloudSources(Array.isArray(result) ? result : []);

      if (!Array.isArray(result) || result.length === 0) {
        try {
          const cloudVaults = await invoke<CloudVaultInfo[]>("list_cloud_vaults");
          const matchingVault = cloudVaults.find(
            (vault) => vault.vault_id === activeVaultId
          );

          if (!matchingVault) {
            setCloudSourcesError(
              `Active vault (${activeVaultId}) is not registered in cloud for this account.`
            );
          } else if (matchingVault.chunk_count > 0) {
            setCloudSourcesError(
              `Cloud vault "${matchingVault.name}" reports ${matchingVault.chunk_count} chunks, but source manifest returned 0 rows.`
            );
          } else {
            setCloudSourcesError(null);
          }
        } catch {
          setCloudSourcesError(null);
        }
      } else {
        setCloudSourcesError(null);
      }
    } catch (error) {
      console.warn("Failed to load cloud sources:", error);
      setCloudSources([]);
      setCloudSourcesError(`vault_id=${activeVaultId} ${String(error)}`);
    } finally {
      setIsLoadingCloudSources(false);
    }
  }, [activeVaultId]);

  useEffect(() => {
    fetchCloudSources();
  }, [fetchCloudSources]);

  const mergedSources = useMemo((): DisplaySource[] => {
    const byId = new Map<string, DisplaySource>();

    for (const source of sources) {
      byId.set(source.id, source);
    }

    for (const cloudSource of cloudSources) {
      if (byId.has(cloudSource.source_id)) {
        continue;
      }

      byId.set(cloudSource.source_id, {
        id: cloudSource.source_id,
        source_type: (cloudSource.source_type as DocumentationSource["source_type"]) || "cloud",
        name: cloudSource.source_name,
        chunk_count: cloudSource.chunk_count,
        created_at: cloudSource.created_at,
        updated_at: cloudSource.updated_at,
        created_by: cloudSource.created_by,
        synced_to_cloud: true,
        status: "ready",
        is_cloud_source: true,
        cloud_only: true,
      });
    }

    return Array.from(byId.values()).sort((a, b) => b.updated_at - a.updated_at);
  }, [sources, cloudSources]);

  // Refetch sources - used after mutations
  const refetchSources = useCallback(async () => {
    if (!activeVaultId) {
      return;
    }

    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: queryKeys.vaults.sources(activeVaultId),
      }),
      fetchCloudSources(),
    ]);
  }, [activeVaultId, fetchCloudSources, queryClient]);

  // Check if a folder source needs refresh (has changed files)
  const checkSourceNeedsRefresh = useCallback(
    async (source: DocumentationSource) => {
      // Only check folder sources - URLs require crawling to check
      if (source.source_type !== "folder" || source.is_cloud_source) {
        console.log(
          "[REFRESH CHECK] Skipping non-folder source:",
          source.name,
          source.source_type
        );
        return;
      }

      // Skip if already checking
      if (refreshCheckInProgress.current.has(source.id)) {
        console.log("[REFRESH CHECK] Already checking:", source.name);
        return;
      }

      refreshCheckInProgress.current.add(source.id);
      console.log("[REFRESH CHECK] Checking source:", source.name, source.id);

      try {
        const result = await invoke<RefreshCheckResult>(
          "check_source_needs_refresh",
          {
            sourceId: source.id,
            vaultId: activeVaultId,
          }
        );

        console.log("[REFRESH CHECK] Result for", source.name, ":", result);

        if (result.needs_refresh) {
          setSourcesNeedingRefresh((prev) => {
            const next = new Map(prev);
            next.set(source.id, result);
            return next;
          });
        } else {
          // Remove from map if it was there before
          setSourcesNeedingRefresh((prev) => {
            if (prev.has(source.id)) {
              const next = new Map(prev);
              next.delete(source.id);
              return next;
            }
            return prev;
          });
        }
      } catch (error) {
        console.error("Failed to check source refresh:", error);
      } finally {
        refreshCheckInProgress.current.delete(source.id);
      }
    },
    [activeVaultId]
  );

  // Check all folder sources for refresh when sources load
  useEffect(() => {
    if (sources.length > 0 && activeVaultId) {
      // Check each folder source in the background
      for (const source of sources) {
        if (source.source_type === "folder" && !source.is_cloud_source) {
          checkSourceNeedsRefresh(source);
        }
      }
    }
  }, [sources, activeVaultId, checkSourceNeedsRefresh]);

  // Reset vault-scoped view state when workspace vault changes
  useEffect(() => {
    setSelectedSource(null);
    selectedSourceIdRef.current = null;
    setSourceChunks([]);
    setFileTreeRoot(null);
    setFileChunks({});
    setSearchResults([]);
    setSourcesNeedingRefresh(new Map());
  }, [activeVaultId]);

  // Threshold for switching to file tree view
  const LARGE_SOURCE_THRESHOLD = 100;

  // Load source details - uses file tree for large sources, direct chunks for small
  const loadSourceChunks = useCallback(
    async (source: DocumentationSource) => {
      // Toggle drawer closed if clicking on the same source
      if (selectedSourceIdRef.current === source.id) {
        setSelectedSource(null);
        selectedSourceIdRef.current = null;
        return;
      }

      try {
        setSelectedSource(source);
        selectedSourceIdRef.current = source.id;
        setSourceChunks([]);
        setFileTreeRoot(null);
        setExpandedPaths(new Set());
        setFileChunks({});

        // Re-check if source needs refresh when opening details
        if (source.source_type === "folder" && !source.is_cloud_source) {
          // Clear the in-progress flag to allow re-checking
          refreshCheckInProgress.current.delete(source.id);
          checkSourceNeedsRefresh(source);
        }

        // Reset drawer search when opening a new source
        setDrawerSearchQuery("");

        // Load excluded paths for this source
        setExcludedPaths(new Set(source.excluded_paths || []));

        // For large sources, load file tree instead of all chunks
        if (source.chunk_count > LARGE_SOURCE_THRESHOLD) {
          setIsLoadingFileTree(true);
          const tree = await invoke<[string, number][]>(
            "get_source_file_tree",
            {
              sourceId: source.id,
              vaultId: activeVaultId,
            }
          );
          const safeTree = Array.isArray(tree) ? tree : [];
          const files = safeTree
            .filter((entry): entry is [string, number] =>
              Array.isArray(entry) && typeof entry[0] === "string"
            )
            .map(([path, count]) => ({
              path,
              count: typeof count === "number" ? count : 0,
            }));
          const isUrlSource = source.source_type === "url";
          const treeRoot = buildFileTree(files, source.file_path ?? null, isUrlSource);
          setFileTreeRoot(treeRoot);
          setIsLoadingFileTree(false);
        } else {
          // For small sources, load all chunks directly
          setIsLoadingChunks(true);
          const chunks = await invoke<DocumentChunk[]>("get_source_chunks", {
            sourceId: source.id,
            vaultId: activeVaultId,
          });
          setSourceChunks(Array.isArray(chunks) ? chunks : []);
          setIsLoadingChunks(false);
        }
      } catch (error) {
        console.error("Failed to load source:", error);
        toastError("Failed to load source");
        setIsLoadingChunks(false);
        setIsLoadingFileTree(false);
      }
    },
    [buildFileTree, activeVaultId, checkSourceNeedsRefresh]
  );

  // Toggle tree path expansion (for hierarchical file tree)
  const toggleTreePath = useCallback((path: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  }, []);

  // Load chunks for a specific file (lazy loading)
  const loadFileChunks = useCallback(
    async (filePath: string) => {
      if (!selectedSource || fileChunks[filePath]) {
        // Already loaded or no source selected - just toggle expansion
        setExpandedPaths((prev) => {
          const next = new Set(prev);
          if (next.has(filePath)) {
            next.delete(filePath);
          } else {
            next.add(filePath);
          }
          return next;
        });
        return;
      }

      try {
        setLoadingFile(filePath);
        const chunks = await invoke<DocumentChunk[]>("get_chunks_for_file", {
          sourceId: selectedSource.id,
          filePath: filePath,
          vaultId: activeVaultId,
        });
        setFileChunks((prev) => ({
          ...prev,
          [filePath]: Array.isArray(chunks) ? chunks : [],
        }));
        setExpandedPaths((prev) => new Set(prev).add(filePath));
      } catch (error) {
        console.error("Failed to load file chunks:", error);
        toastError("Failed to load file chunks");
      } finally {
        setLoadingFile(null);
      }
    },
    [selectedSource, fileChunks, activeVaultId]
  );

  // Toggle exclusion for a directory path
  const handleToggleExclusion = useCallback(
    async (directoryPath: string) => {
      if (!selectedSource || !activeVaultId) return;

      setTogglingExclusion(directoryPath);

      try {
        const newExcluded = new Set(excludedPaths);
        const isCurrentlyExcluded = newExcluded.has(directoryPath);

        if (isCurrentlyExcluded) {
          newExcluded.delete(directoryPath);
        } else {
          newExcluded.add(directoryPath);
        }

        const excludedArray = Array.from(newExcluded);

        await invoke("update_source_excluded_paths", {
          vaultId: activeVaultId,
          sourceId: selectedSource.id,
          excludedPaths: excludedArray,
        });

        setExcludedPaths(newExcluded);

        toast.success(
          isCurrentlyExcluded
            ? "Directory included in recommendations and chat"
            : "Directory excluded from recommendations and chat"
        );
      } catch (error) {
        console.error("Failed to update exclusion:", error);
        toastError("Failed to update exclusion");
      } finally {
        setTogglingExclusion(null);
      }
    },
    [selectedSource, activeVaultId, excludedPaths]
  );

  // Delete chunks by directory path
  const handleDeleteByDirectory = useCallback(
    async (directoryPath: string, chunkCount: number, isFolder: boolean) => {
      if (!selectedSource) return;

      const itemType = isFolder ? "folder" : "file";
      const displayPath = directoryPath.startsWith("folder:")
        ? directoryPath.slice(7)
        : directoryPath;
      const confirmed = await askDialog(
        `Delete all ${chunkCount} chunk${
          chunkCount !== 1 ? "s" : ""
        } from this ${itemType}?\n\n${displayPath}`
      );
      if (!confirmed) return;

      // Set deleting state immediately
      setDeletingPath(directoryPath);

      // For folders, use the relative path (displayPath) since file_path in DB is relative
      // For files, use the full path from the DB (directoryPath)
      const pathToDelete = isFolder ? displayPath : directoryPath;

      // Use toast.promise for a loading toast that updates on completion
      const deletePromise = (async () => {
        const deleted = await invoke<number>("delete_chunks_by_directory", {
          sourceId: selectedSource.id,
          directoryPath: pathToDelete,
        });

        // Clear cached chunks for this path
        setFileChunks((prev) => {
          const next = { ...prev };
          Object.keys(next).forEach((key) => {
            if (key.startsWith(pathToDelete) || key === directoryPath) {
              delete next[key];
            }
          });
          return next;
        });

        // Reload the source to update counts
        await refetchSources();

        // Reload the file tree for the selected source
        const tree = await invoke<[string, number][]>("get_source_file_tree", {
          sourceId: selectedSource.id,
          vaultId: activeVaultId,
        });
        const files = tree.map(([path, count]) => ({ path, count }));
        const isUrlSource = selectedSource.source_type === "url";
        const treeRoot = buildFileTree(files, selectedSource.file_path ?? null, isUrlSource);
        setFileTreeRoot(treeRoot);

        // Update the selected source chunk count
        const updatedSources = await invoke<DocumentationSource[]>(
          "get_documentation_sources",
          {}
        );
        const updatedSource = updatedSources.find(
          (s) => s.id === selectedSource.id
        );
        if (updatedSource) {
          setSelectedSource(updatedSource);
        }

        return deleted;
      })();

      toast.promise(deletePromise, {
        loading: `Deleting ${chunkCount} chunk${
          chunkCount !== 1 ? "s" : ""
        } from ${displayPath.split("/").pop() || displayPath}...`,
        success: (deleted) =>
          `Deleted ${deleted} chunk${deleted !== 1 ? "s" : ""}`,
        error: (err) => `Failed to delete: ${err}`,
      });

      try {
        await deletePromise;
      } catch (error) {
        console.error("Failed to delete chunks:", error);
      } finally {
        setDeletingPath(null);
      }
    },
    [selectedSource, buildFileTree, refetchSources, activeVaultId]
  );

  // Flattened tree row type for virtualization
  interface FlatTreeRow {
    type: "folder" | "file" | "chunk";
    key: string;
    depth: number;
    name: string;
    fullPath: string;
    chunkCount: number;
    isExpanded: boolean;
    isLoading?: boolean;
    chunk?: DocumentChunk;
    chunkIndex?: number;
  }

  // Calculate tree statistics for URL sources
  const treeStats = useMemo(() => {
    if (!fileTreeRoot) return { pageCount: 0, avgChunksPerPage: 0 };

    let pageCount = 0;
    let totalChunks = 0;

    const countPages = (node: FileTreeNode) => {
      if (node.isFile) {
        pageCount++;
        totalChunks += node.chunkCount;
      } else {
        node.children.forEach(child => countPages(child));
      }
    };

    fileTreeRoot.children.forEach(child => countPages(child));

    return {
      pageCount,
      avgChunksPerPage: pageCount > 0 ? Math.round(totalChunks / pageCount) : 0
    };
  }, [fileTreeRoot]);

  // Check if node matches search query
  const nodeMatchesSearch = useCallback((node: FileTreeNode, query: string): boolean => {
    const q = query.toLowerCase();
    // Check if node name matches
    if (node.name.toLowerCase().includes(q)) return true;
    // Check if full path matches
    if (node.fullPath.toLowerCase().includes(q)) return true;
    // For files, check chunks if loaded
    if (node.isFile && fileChunks[node.fullPath]) {
      return fileChunks[node.fullPath].some(
        chunk =>
          (chunk.heading?.toLowerCase().includes(q)) ||
          (chunk.title?.toLowerCase().includes(q)) ||
          (chunk.content?.toLowerCase().includes(q))
      );
    }
    // For folders, check children recursively
    if (!node.isFile) {
      for (const child of node.children.values()) {
        if (nodeMatchesSearch(child, query)) return true;
      }
    }
    return false;
  }, [fileChunks]);

  // Flatten tree for virtualization - only visible nodes
  const flattenedRows = useMemo((): FlatTreeRow[] => {
    if (!fileTreeRoot) return [];

    const rows: FlatTreeRow[] = [];
    const searchQuery = drawerSearchQuery.trim().toLowerCase();

    const traverse = (children: Map<string, FileTreeNode>, depth: number, parentMatches: boolean = false) => {
      // Sort: folders first, then files, alphabetically
      const entries = Array.from(children.entries()).sort(
        ([aName, aNode], [bName, bNode]) => {
          if (aNode.isFile !== bNode.isFile) return aNode.isFile ? 1 : -1;
          return aName.localeCompare(bName);
        }
      );

      for (const [name, node] of entries) {
        // Check if this node or any descendant matches the search
        const nodeMatches = !searchQuery || parentMatches || nodeMatchesSearch(node, searchQuery);

        // Skip nodes that don't match search
        if (searchQuery && !nodeMatches) continue;

        const isExpanded = expandedPaths.has(node.fullPath) || (!!searchQuery && !node.isFile);

        if (!node.isFile) {
          // Folder row
          rows.push({
            type: "folder",
            key: node.fullPath,
            depth,
            name,
            fullPath: node.fullPath,
            chunkCount: node.chunkCount,
            isExpanded,
          });

          if (isExpanded) {
            traverse(node.children, depth + 1, nodeMatches && !!searchQuery);
          }
        } else {
          // File row
          const isLoading = loadingFile === node.fullPath;
          rows.push({
            type: "file",
            key: node.fullPath,
            depth,
            name,
            fullPath: node.fullPath,
            chunkCount: node.chunkCount,
            isExpanded,
            isLoading,
          });

          // If file is expanded, add chunk rows
          if (isExpanded) {
            const chunks = fileChunks[node.fullPath] || [];
            chunks.forEach((chunk, index) => {
              // If searching, only show matching chunks
              if (searchQuery) {
                const chunkMatches =
                  (chunk.heading?.toLowerCase().includes(searchQuery)) ||
                  (chunk.title?.toLowerCase().includes(searchQuery)) ||
                  (chunk.content?.toLowerCase().includes(searchQuery));
                if (!chunkMatches) return;
              }

              rows.push({
                type: "chunk",
                key: `${node.fullPath}:chunk:${chunk.id}`,
                depth: depth + 1,
                name: chunk.heading || chunk.title,
                fullPath: node.fullPath,
                chunkCount: 0,
                isExpanded: false,
                chunk,
                chunkIndex: index,
              });
            });
          }
        }
      }
    };

    traverse(fileTreeRoot.children, 0);
    return rows;
  }, [fileTreeRoot, expandedPaths, fileChunks, loadingFile, drawerSearchQuery, nodeMatchesSearch]);

  // Ref for virtualized container
  const treeContainerRef = useRef<HTMLDivElement>(null);

  // Ref for source drawer (for click-outside detection)
  const drawerRef = useRef<HTMLDivElement>(null);

  // Virtualizer for tree rows
  const rowVirtualizer = useVirtualizer({
    count: flattenedRows.length,
    getScrollElement: () => treeContainerRef.current,
    estimateSize: (index) => {
      const row = flattenedRows[index];
      if (row?.type === "chunk") return 54; // Chunk preview height (48px + 6px gap)
      return 32; // Folder/file row height
    },
    overscan: 10,
  });

  // Sources are now loaded automatically by useVaultSourcesQuery
  // React Query handles caching and background refetching

  // Debounced full-text search
  useEffect(() => {
    // Clear any pending search
    if (searchDebounceRef.current) {
      clearTimeout(searchDebounceRef.current);
    }

    // Clear results if query is empty
    if (!searchQuery.trim()) {
      setSearchResults([]);
      setIsSearching(false);
      return;
    }

    // Debounce search for 300ms
    setIsSearching(true);
    searchDebounceRef.current = setTimeout(async () => {
      if (!activeVaultId) {
        setIsSearching(false);
        return;
      }

      try {
        const results = await invoke<VaultSearchResult[]>(
          "search_vault_chunks",
          {
            vaultId: activeVaultId,
            query: searchQuery.trim(),
            limit: 100,
          }
        );
        setSearchResults(Array.isArray(results) ? results : []);
      } catch (error) {
        console.error("Search failed:", error);
        setSearchResults([]);
      } finally {
        setIsSearching(false);
      }
    }, 300);

    return () => {
      if (searchDebounceRef.current) {
        clearTimeout(searchDebounceRef.current);
      }
    };
  }, [searchQuery, activeVaultId]);

  // Note: sources-updated event listener is now handled globally by TauriQuerySync
  // which automatically invalidates the React Query cache

  // Check for pending indexing jobs on mount (only once)
  const pendingCheckDone = React.useRef(false);
  useEffect(() => {
    if (pendingCheckDone.current) return;
    pendingCheckDone.current = true;

    const checkPending = async () => {
      try {
        const pending = await invoke<PendingSource[]>("check_pending_indexing");
        setPendingSources(pending);
        if (pending.length > 0) {
          toast.info(
            `${pending.length} source(s) have incomplete indexing that can be resumed`,
            { id: "pending-indexing-toast", duration: 5000 }
          );
        }
      } catch (error) {
        console.error("Failed to check pending indexing:", error);
      }
    };
    checkPending();
  }, []);

  // Poll for pending chunk progress while resuming
  useEffect(() => {
    if (!resumingSourceId) return;

    const pollInterval = setInterval(async () => {
      try {
        const pending = await invoke<PendingSource[]>("check_pending_indexing");
        console.log("[PENDING] Polled status:", pending);
        setPendingSources(pending);

        // Check if the resuming source is done
        const stillPending = pending.find(
          (p) => p.source_id === resumingSourceId
        );
        if (!stillPending) {
          // Indexing complete for this source
          setResumingSourceId(null);
          await refetchSources();
        }
      } catch (error) {
        console.error("Failed to poll pending status:", error);
      }
    }, 1000); // Poll every 1 second for responsive progress

    return () => clearInterval(pollInterval);
  }, [resumingSourceId, refetchSources]);

  // Refresh pending indexing banner when backend reports updates
  useEffect(() => {
    let unlisten: (() => void) | null = null;

    const setup = async () => {
      unlisten = await listen("pending-indexing-updated", async () => {
        try {
          const pending = await invoke<PendingSource[]>("check_pending_indexing");
          setPendingSources(pending);
          if (pending.length > 0) {
            toast.info(
              `${pending.length} source(s) have incomplete indexing that can be resumed`,
              { id: "pending-indexing-toast", duration: 5000 }
            );
          }
        } catch (error) {
          console.error("Failed to refresh pending indexing:", error);
        }
      });
    };

    setup();

    return () => {
      if (unlisten) {
        unlisten();
      }
    };
  }, []);

  const handleResumePending = async (pending: PendingSource) => {
    try {
      setResumingSourceId(pending.source_id);
      // Don't await - let it run in background while we poll for progress
      invoke<string>("resume_pending_indexing", {
        sourceId: pending.source_id,
        vaultId: pending.vault_id,
      })
        .then(() => {
          toast.success(`Finished indexing "${pending.source_name}"`);
          setPendingSources((prev) =>
            prev.filter((p) => p.source_id !== pending.source_id)
          );
          refetchSources();
        })
        .catch((error) => {
          console.error("Failed to resume indexing:", error);
          toastError(`Failed to resume: ${error}`);
        })
        .finally(() => {
          setResumingSourceId(null);
        });

      toast.info(`Resuming indexing for "${pending.source_name}"...`);
    } catch (error) {
      console.error("Failed to start resume:", error);
      toastError(`Failed to start resume: ${error}`);
      setResumingSourceId(null);
    }
  };

  const handleCancelPending = async (pending: PendingSource) => {
    const confirmed = await askDialog(
      `Cancel pending indexing for "${pending.source_name}"? ${pending.pending_count} chunks will not be indexed.`
    );
    if (!confirmed) return;

    try {
      await invoke<string>("cancel_pending_indexing", {
        sourceId: pending.source_id,
        vaultId: pending.vault_id,
      });
      toast.success(`Cancelled pending indexing for "${pending.source_name}"`);
      setPendingSources((prev) =>
        prev.filter((p) => p.source_id !== pending.source_id)
      );
      await refetchSources();
    } catch (error) {
      console.error("Failed to cancel pending indexing:", error);
      toastError(`Failed to cancel: ${error}`);
    }
  };

  // Close dropdowns when clicking outside
  useEffect(() => {
    const handleClickOutside = () => {
      setShowAddMenu(false);
    };
    document.addEventListener("click", handleClickOutside);
    return () => document.removeEventListener("click", handleClickOutside);
  }, []);

  // Close drawer when clicking outside or pressing Escape
  useEffect(() => {
    if (!selectedSource) return;

    const handleClickOutside = (e: MouseEvent) => {
      // Don't close if clicking on a source item - let the onClick handler manage toggle
      const target = e.target as HTMLElement;
      if (target.closest(".source-item")) {
        return;
      }
      if (drawerRef.current && !drawerRef.current.contains(e.target as Node)) {
        setSelectedSource(null);
        selectedSourceIdRef.current = null;
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelectedSource(null);
        selectedSourceIdRef.current = null;
      }
    };

    // Use setTimeout to avoid immediate trigger from the click that opened the drawer
    const timeoutId = setTimeout(() => {
      document.addEventListener("mousedown", handleClickOutside);
      document.addEventListener("keydown", handleKeyDown);
    }, 0);

    return () => {
      clearTimeout(timeoutId);
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [selectedSource]);

  const handleDelete = async (source: DocumentationSource) => {
    // Different messaging based on source type and vault sync status
    let message: string;
    const isInSyncedVault = activeVault?.sync_enabled || activeVault?.org_id;

    if (source.is_cloud_source || source.synced_to_cloud) {
      // Source is synced - will try to delete from cloud (if user has write access)
      message = `Delete "${source.name}" everywhere?\n\nThis will remove it from your device and attempt to delete from the cloud.`;
    } else if (isInSyncedVault) {
      // Local source in a synced vault - not yet synced
      message = `Delete "${source.name}" and all its ${source.chunk_count} chunks?`;
    } else {
      // Local source in a local-only vault
      message = `Delete "${source.name}" and all its ${source.chunk_count} chunks?`;
    }

    const confirmed = await askDialog(message);
    if (!confirmed) return;

    if (!activeVaultId) {
      toastError("No workspace vault is available");
      return;
    }

    try {
      setDeletingSourceId(source.id);
      const result = await invoke<DeleteSourceResult>(
        "delete_documentation_source",
        {
          sourceId: source.id,
          vaultId: activeVaultId,
        }
      );
      if (source.is_cloud_source || source.synced_to_cloud) {
        toast.success(`Deleted "${source.name}"`);
      } else {
        toast.success(`Deleted ${result.chunks_deleted} chunks`);
      }
      await refetchSources();
    } catch (error) {
      console.error("Failed to delete source:", error);
      toastError(`Failed to delete source: ${error}`);
    } finally {
      setDeletingSourceId(null);
    }
  };

  const handleRefresh = async (source: DocumentationSource) => {
    if (source.source_type === "paste") {
      toast.info("Pasted content cannot be refreshed");
      return;
    }

    if (!activeVaultId) {
      toastError("No workspace vault is available");
      return;
    }

    try {
      setRefreshingSourceId(source.id);
      const result = await invoke<string>("refresh_documentation_source", {
        sourceId: source.id,
        vaultId: activeVaultId,
      });
      toast.success(result || `Refreshed "${source.name}"`);

      // Clear the needs refresh status
      setSourcesNeedingRefresh((prev) => {
        if (prev.has(source.id)) {
          const next = new Map(prev);
          next.delete(source.id);
          return next;
        }
        return prev;
      });

      await refetchSources();
    } catch (error) {
      console.error("Failed to refresh source:", error);
      toastError(`Failed to refresh: ${error}`);
    } finally {
      setRefreshingSourceId(null);
    }
  };

  const formatDate = (timestamp: number) => {
    const date = new Date(timestamp * 1000);
    const now = new Date();
    const diff = now.getTime() - date.getTime();
    if (diff < 60000) return "Just now";
    if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
    return date.toLocaleDateString();
  };

  const normalizePath = (p: string) => p.replace(/\\/g, "/");

  const getRelativeChunkPath = useCallback(
    (chunkFilePath: string, basePath?: string) => {
      const full = normalizePath(chunkFilePath);
      if (!basePath) return full;

      const base = normalizePath(basePath).replace(/\/$/, "");
      if (full === base) return full;
      if (full.startsWith(base + "/")) return full.slice(base.length + 1);
      return full;
    },
    []
  );

  const getSourceIcon = (source: DocumentationSource) => {
    switch (source.source_type) {
      case "url":
        return <GlobeIcon width={18} height={18} />;
      case "folder":
        return <FolderIcon width={18} height={18} />;
      case "paste":
        return <ClipboardIcon width={18} height={18} />;
      case "google-doc":
        return <GoogleDocsIcon width={18} height={18} />;
      case "cloud":
        return <CloudIcon width={18} height={18} />;
      default:
        return <ChunksIcon width={18} height={18} />;
    }
  };

  const filteredSources = mergedSources.filter((source) => {
    // When there's a search query with results, we show search results instead
    if (searchQuery && searchResults.length > 0) return false;
    if (!searchQuery) return true;
    const q = searchQuery.toLowerCase();
    return (
      source.name.toLowerCase().includes(q) ||
      source.url?.toLowerCase().includes(q) ||
      source.file_path?.toLowerCase().includes(q) ||
      source.folder?.toLowerCase().includes(q)
    );
  });

  const handleDownloadCloudSource = useCallback(
    async (source: DisplaySource) => {
      if (!activeVaultId) {
        toastError("No workspace vault is available");
        return;
      }

      setDownloadingSourceIds((prev) => new Set(prev).add(source.id));

      try {
        const result = await invoke<SourceDownloadResult>(
          "download_vault_source_from_cloud",
          {
            vaultId: activeVaultId,
            sourceId: source.id,
          }
        );

        toast.success(
          `Downloaded \"${source.name}\" (${result.chunks_inserted} new chunks)`
        );

        await refetchSources();
        await fetchCloudSources();
      } catch (error) {
        console.error("Failed to download cloud source:", error);
        toastError(`Failed to download source: ${error}`);
      } finally {
        setDownloadingSourceIds((prev) => {
          const next = new Set(prev);
          next.delete(source.id);
          return next;
        });
      }
    },
    [activeVaultId, refetchSources, fetchCloudSources]
  );

  // Group search results by source for display
  const groupedSearchResults = useMemo(() => {
    const groups: Record<
      string,
      {
        sourceName: string;
        sourceType: string;
        sourceId: string;
        chunks: VaultSearchResult[];
      }
    > = {};
    searchResults.forEach((result) => {
      if (!groups[result.source_id]) {
        groups[result.source_id] = {
          sourceName: result.source_name,
          sourceType: result.source_type,
          sourceId: result.source_id,
          chunks: [],
        };
      }
      groups[result.source_id].chunks.push(result);
    });
    return Object.values(groups);
  }, [searchResults]);

  // Group sources by folder
  const groupedSources = React.useMemo(() => {
    const groups: Record<string, DisplaySource[]> = {};
    filteredSources.forEach((source) => {
      const folder = source.folder || "";
      if (!groups[folder]) groups[folder] = [];
      groups[folder].push(source);
    });
    // Sort folders alphabetically, with empty folder last
    const sortedFolders = Object.keys(groups).sort((a, b) => {
      if (a === "") return 1;
      if (b === "") return -1;
      return a.localeCompare(b);
    });
    return { groups, sortedFolders };
  }, [filteredSources]);

  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(
    new Set()
  );
  const [editingFolder, setEditingFolder] = useState(false);
  const [folderInput, setFolderInput] = useState("");
  const [editingName, setEditingName] = useState(false);
  const [nameInput, setNameInput] = useState("");

  // Get unique folder names for suggestions
  const existingFolders = React.useMemo(() => {
    const folders = new Set<string>();
    mergedSources.forEach((s) => {
      if (s.folder) folders.add(s.folder);
    });
    return Array.from(folders).sort();
  }, [mergedSources]);

  const handleUpdateFolder = async (
    sourceId: string,
    folder: string | null
  ) => {
    if (!activeVaultId) {
      toastError("No workspace available");
      return;
    }
    try {
      await invoke("update_source_folder", {
        vaultId: activeVaultId,
        sourceId,
        folder: folder || null,
      });

      // Optimistically update the React Query cache for responsive UI
      const updatedSources = sources.map((s) =>
        s.id === sourceId ? { ...s, folder: folder || undefined } : s
      );
      queryClient.setQueryData(
        queryKeys.vaults.sources(activeVaultId),
        updatedSources
      );

      // Update selected source if it's the one being updated
      if (selectedSource && selectedSource.id === sourceId) {
        setSelectedSource({ ...selectedSource, folder: folder || undefined });
      }

      toast.success(folder ? `Moved to "${folder}"` : "Removed from folder");
      setEditingFolder(false);
    } catch (error) {
      console.error("Failed to update folder:", error);
      toastError("Failed to update folder");
    }
  };

  const handleUpdateName = async (sourceId: string, name: string) => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      toastError("Name cannot be empty");
      return;
    }
    if (!activeVaultId) {
      toastError("No workspace available");
      return;
    }
    try {
      await invoke("update_source_name", {
        vaultId: activeVaultId,
        sourceId,
        name: trimmedName,
      });

      // Optimistically update the React Query cache for responsive UI
      const updatedSources = sources.map((s) =>
        s.id === sourceId ? { ...s, name: trimmedName } : s
      );
      queryClient.setQueryData(
        queryKeys.vaults.sources(activeVaultId),
        updatedSources
      );

      // Update selected source if it's the one being renamed
      if (selectedSource && selectedSource.id === sourceId) {
        setSelectedSource({ ...selectedSource, name: trimmedName });
      }

      setEditingName(false);
    } catch (error) {
      console.error("Failed to rename source:", error);
      toastError("Failed to rename source");
    }
  };

  const toggleFolder = (folder: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folder)) {
        next.delete(folder);
      } else {
        next.add(folder);
      }
      return next;
    });
  };

  return (
    <div className="sources-panel">
      {/* Breadcrumb Bar */}
      <div className="sources-breadcrumb-bar">
        <div className="sources-breadcrumb">
          <span className="sources-breadcrumb__label">
            Knowledge Base
          </span>
        </div>
        <HeaderActionRow className="sources-breadcrumb__actions">
          <PresenceAvatars />
          {/* Search */}
          <HeaderSearch
            value={searchQuery}
            onValueChange={setSearchQuery}
            label="Search sources"
          />
        {/* Add Source */}
        <div
          className="add-source-dropdown"
          onClick={(e) => e.stopPropagation()}
        >
          <HeaderActionButton
            label="Add source"
            icon={<LuPlus />}
            iconOnly={false}
            tone="primary"
            className="add-source-dropdown__trigger"
            onClick={() => setShowAddMenu(!showAddMenu)}
          />

          {showAddMenu && (
            <div className="add-source-dropdown__menu">
              <button
                onClick={() => {
                  if (!activeVaultId) {
                    toastError("No workspace vault is available");
                    setShowAddMenu(false);
                    return;
                  }
                  onAddUrl(activeVaultId);
                  setShowAddMenu(false);
                }}
              >
                <GlobeIcon width={16} height={16} />
                Website / URL
              </button>
              <button
                onClick={() => {
                  if (!activeVaultId) {
                    toastError("No workspace vault is available");
                    setShowAddMenu(false);
                    return;
                  }
                  onAddGoogleDoc(activeVaultId);
                  setShowAddMenu(false);
                }}
              >
                <GoogleDocsIcon width={16} height={16} />
                Google Docs
              </button>
              <button
                onClick={() => {
                  if (!activeVaultId) {
                    toastError("No workspace vault is available");
                    setShowAddMenu(false);
                    return;
                  }
                  onAddFolder(activeVaultId);
                  setShowAddMenu(false);
                }}
              >
                <FolderIcon width={16} height={16} />
                Local Folder
              </button>
              <button
                onClick={() => {
                  if (!activeVaultId) {
                    toastError("No workspace vault is available");
                    setShowAddMenu(false);
                    return;
                  }
                  onAddPaste(activeVaultId);
                  setShowAddMenu(false);
                }}
              >
                <ClipboardIcon width={16} height={16} />
                Paste Text
              </button>
            </div>
          )}
        </div>
        </HeaderActionRow>
      </div>

      {/* Pending Indexing Banner */}
      {pendingSources.length > 0 && (
        <div className="pending-indexing-banner">
          <div className="pending-indexing-banner__header">
            <RefreshIcon
              width={16}
              height={16}
              className={resumingSourceId ? "spinning" : ""}
            />
            <span>
              {pendingSources.length} source(s) have incomplete indexing
            </span>
          </div>
          {!docsBaseUrl?.trim() && (
            <div className="sources-warning">
              <div className="sources-warning__text">
                No docs domain set — indexed files will show file paths instead of URLs. If your docs are published online, set a domain to generate clickable links.
              </div>
              <button
                className="btn-secondary"
                onClick={() => onOpenDocsSettings?.()}
              >
                Set docs domain
              </button>
            </div>
          )}
          <div className="pending-indexing-banner__list">
            {pendingSources.map((pending) => {
              const total =
                pending.total_count ||
                pending.pending_count + pending.completed_count;
              const progressPercent =
                total > 0
                  ? Math.round((pending.completed_count / total) * 100)
                  : 0;
              return (
                <div key={pending.source_id} className="pending-indexing-item">
                  <div className="pending-indexing-item__info">
                    <span className="pending-indexing-item__name">
                      {pending.source_name}
                    </span>
                    <span className="pending-indexing-item__count">
                      {pending.completed_count.toLocaleString()} /{" "}
                      {total.toLocaleString()} chunks indexed ({progressPercent}
                      %)
                    </span>
                    <div className="pending-indexing-item__progress">
                      <div
                        className="pending-indexing-item__progress-fill"
                        style={{ width: `${progressPercent}%` }}
                      />
                    </div>
                  </div>
                  <div className="pending-indexing-item__actions">
                    <button
                      className="pending-indexing-item__resume"
                      onClick={() => handleResumePending(pending)}
                      disabled={resumingSourceId === pending.source_id}
                    >
                      {resumingSourceId === pending.source_id ? (
                        <RefreshIcon
                          width={14}
                          height={14}
                          className="spinning"
                        />
                      ) : (
                        "Resume"
                      )}
                    </button>
                    <button
                      className="pending-indexing-item__cancel"
                      onClick={() => handleCancelPending(pending)}
                      disabled={resumingSourceId === pending.source_id}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Sources List */}
      <div className="sources-panel__content">
        {isLoading ? (
          <div className="sources-panel__empty">
            <div className="loading-spinner" />
            <p>Loading sources...</p>
          </div>
        ) : isSearching ? (
          <div className="sources-panel__empty">
            <div className="loading-spinner" />
            <p>Searching...</p>
          </div>
        ) : searchQuery && groupedSearchResults.length > 0 ? (
          /* Full-text search results view */
          <div className="sources-panel__list search-results">
            <div className="search-results__header">
              <span>
                {searchResults.length} result
                {searchResults.length !== 1 ? "s" : ""} in{" "}
                {groupedSearchResults.length} source
                {groupedSearchResults.length !== 1 ? "s" : ""}
              </span>
              <button
                className="search-results__clear"
                onClick={() => setSearchQuery("")}
              >
                Clear
              </button>
            </div>
            {groupedSearchResults.map((group) => (
              <div key={group.sourceId} className="search-result-group">
                <div className="search-result-group__header">
                  {group.sourceType === "url" && (
                    <GlobeIcon width={14} height={14} />
                  )}
                  {group.sourceType === "folder" && (
                    <FolderIcon width={14} height={14} />
                  )}
                  {group.sourceType === "paste" && (
                    <ClipboardIcon width={14} height={14} />
                  )}
                  {group.sourceType === "google-doc" && (
                    <GoogleDocsIcon width={14} height={14} />
                  )}
                  {group.sourceType === "cloud" && (
                    <CloudIcon width={14} height={14} />
                  )}
                  <span className="search-result-group__name">
                    {group.sourceName}
                  </span>
                  <span className="search-result-group__count">
                    {group.chunks.length}
                  </span>
                </div>
                <div className="search-result-group__chunks">
                  {group.chunks.map((chunk) => (
                    <div key={chunk.chunk_id} className="search-result-chunk">
                      <div className="search-result-chunk__header">
                        <span className="search-result-chunk__title">
                          {chunk.heading || chunk.title}
                        </span>
                        {chunk.file_path && (
                          <span className="search-result-chunk__path">
                            {chunk.file_path.split("/").pop()}
                          </span>
                        )}
                      </div>
                      <p className="search-result-chunk__content">
                        {chunk.content.length > 200
                          ? chunk.content.slice(0, 200) + "..."
                          : chunk.content}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        ) : searchQuery && searchResults.length === 0 ? (
          <div className="sources-panel__empty">
            <SearchIcon width={40} height={40} />
            <h3>No matches found</h3>
            <p>Try different keywords or search terms.</p>
          </div>
        ) : filteredSources.length === 0 ? (
          <div className="sources-panel__empty">
            {mergedSources.length === 0 ? (
              <>
                <div className="sources-panel__empty-art" aria-hidden="true">
                  <svg viewBox="20 0 220 170" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <defs>
                      <linearGradient id="sourceCardGrad" x1="110" y1="30" x2="110" y2="120" gradientUnits="userSpaceOnUse">
                        <stop offset="0" stopColor="var(--surface-1)" />
                        <stop offset="1" stopColor="var(--surface-2)" />
                      </linearGradient>
                      <linearGradient id="sourceAccentGrad" x1="110" y1="20" x2="110" y2="130" gradientUnits="userSpaceOnUse">
                        <stop offset="0" stopColor="var(--accent-color)" stopOpacity="0.15" />
                        <stop offset="1" stopColor="var(--accent-color)" stopOpacity="0.02" />
                      </linearGradient>
                    </defs>

                    {/* Floor Shadow */}
                    <ellipse cx="128" cy="136" rx="72" ry="8" fill="color-mix(in srgb, var(--accent-color) 10%, transparent)" />

                    {/* Background card (tilted right) */}
                    <rect x="95" y="32" width="76" height="96" rx="12" transform="rotate(6 133 80)" fill="url(#sourceAccentGrad)" stroke="color-mix(in srgb, var(--accent-color) 20%, transparent)" strokeWidth="1.5" />

                    {/* Foreground card */}
                    <rect x="85" y="24" width="86" height="104" rx="12" fill="url(#sourceCardGrad)" stroke="color-mix(in srgb, var(--border-1) 80%, transparent)" strokeWidth="1.5" />

                    {/* Document Info */}
                    <rect x="100" y="44" width="40" height="6" rx="3" fill="var(--text-tertiary)" opacity="0.4" />
                    <rect x="100" y="58" width="56" height="4" rx="2" fill="var(--text-tertiary)" opacity="0.2" />
                    <rect x="100" y="68" width="50" height="4" rx="2" fill="var(--text-tertiary)" opacity="0.2" />
                    <rect x="100" y="78" width="44" height="4" rx="2" fill="var(--text-tertiary)" opacity="0.2" />

                    {/* Database / Nodes Decoration */}
                    <circle cx="108" cy="100" r="10" fill="color-mix(in srgb, var(--accent-color) 20%, transparent)" stroke="var(--accent-color)" strokeWidth="1.5" />
                    <circle cx="108" cy="100" r="3" fill="var(--accent-color)" />

                    <path d="M118 100 L128 100" stroke="var(--accent-color)" strokeWidth="1.5" strokeLinecap="round" strokeDasharray="3 3" />

                    <circle cx="138" cy="100" r="6" stroke="color-mix(in srgb, var(--border-1) 80%, transparent)" strokeWidth="1.5" />
                  </svg>
                </div>
                <h3>No sources yet</h3>
                <p>
                  Add documentation from URLs, folders, or paste text directly.
                </p>
                {cloudSourcesError && (
                  <p className="sources-panel__error">
                    Failed to load cloud sources for this vault: {cloudSourcesError}
                  </p>
                )}
                <button
                  type="button"
                  className="sources-panel__empty-cta"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowAddMenu(true);
                  }}
                >
                  <PlusIcon width={12} height={12} />
                  Add Source
                </button>
              </>
            ) : (
              <>
                <InboxIcon width={40} height={40} />
                <h3>No matches</h3>
                <p>Try a different search term.</p>
              </>
            )}
          </div>
        ) : (
          <div className="sources-panel__list">
            {groupedSources.sortedFolders.map((folder) => {
              const folderSources = groupedSources.groups[folder];
              const isCollapsed = collapsedFolders.has(folder);
              const folderChunks = folderSources.reduce(
                (sum, s) => sum + s.chunk_count,
                0
              );

              return (
                <div key={folder || "__ungrouped__"} className="source-folder">
                  {folder && (
                    <button
                      className="source-folder__header"
                      onClick={() => toggleFolder(folder)}
                    >
                      <ChevronDownIcon
                        width={14}
                        height={14}
                        className={`source-folder__chevron ${
                          isCollapsed ? "collapsed" : ""
                        }`}
                      />
                      <FolderIcon
                        width={14}
                        height={14}
                        className="source-folder__icon"
                      />
                      <span className="source-folder__name">{folder}</span>
                      <span className="source-folder__count">
                        {folderSources.length} {folderSources.length === 1 ? 'source' : 'sources'} · {folderChunks} {folderChunks === 1 ? 'chunk' : 'chunks'}
                      </span>
                    </button>
                  )}
                  {!isCollapsed && (
                    <div
                      className={`source-folder__items ${
                        folder ? "indented" : ""
                      }`}
                    >
                      {folderSources.map((source) => {
                        const isCloudOnly = !!source.cloud_only;
                        const canDownloadFromCloud = source.is_cloud_source;
                        const isDownloading = downloadingSourceIds.has(source.id);
                        const cloudActionLabel = isDownloading
                          ? "Syncing source from cloud"
                          : isCloudOnly
                            ? "Download to this device"
                            : "Update local copy from cloud";

                        return (
                        <div
                          key={source.id}
                          className={`source-item ${
                            deletingSourceId === source.id ? "deleting" : ""
                          } ${
                            refreshingSourceId === source.id ? "refreshing" : ""
                          } ${
                            selectedSource?.id === source.id ? "selected" : ""
                          } ${
                            isCloudOnly ? "source-item--cloud-only" : ""
                          }`}
                          onClick={() => {
                            if (isCloudOnly) {
                              return;
                            }
                            loadSourceChunks(source);
                          }}
                        >
                          <div className="source-item__icon">
                            {getSourceIcon(source)}
                          </div>
                          <div className="source-item__content">
                            <div className="source-item__name">
                              {source.name}
                              {source.is_cloud_source && (
                                <CloudIcon
                                  width={12}
                                  height={12}
                                  className="source-item__cloud"
                                />
                              )}
                              {!source.is_cloud_source &&
                                source.synced_to_cloud && (
                                  <span title="Synced to cloud">
                                    <CheckIcon
                                      width={11}
                                      height={11}
                                      className="source-item__synced"
                                    />
                                  </span>
                                )}
                            </div>
                            <div className="source-item__meta">
                              {source.chunk_count} chunks ·{" "}
                              {formatDate(source.updated_at)}
                              {source.created_by &&
                                ` · Uploaded by ${source.created_by}`}
                              {isCloudOnly && " · Cloud only"}
                              {source.status === "indexing" && " · Indexing..."}
                              {source.status === "error" && " · Failed"}
                            </div>
                          </div>
                          <div className="source-item__actions">
                            {canDownloadFromCloud && (
                              <button
                                className="source-item__action source-item__action--download"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleDownloadCloudSource(source);
                                }}
                                disabled={isDownloading}
                                title={cloudActionLabel}
                                aria-label={cloudActionLabel}
                              >
                                {isDownloading ? (
                                  <RefreshIcon
                                    width={14}
                                    height={14}
                                    className="spinning"
                                  />
                                ) : isCloudOnly ? (
                                  <DownloadIcon width={14} height={14} />
                                ) : (
                                  <RefreshIcon width={14} height={14} />
                                )}
                              </button>
                            )}
                            {/* Show refresh button for:
                                - URL sources (always, since we can't check without crawling)
                                - Folder sources only when they need refresh */}
                            {!isCloudOnly &&
                              !source.is_cloud_source &&
                              source.source_type !== "paste" &&
                              (source.source_type === "url" ||
                                sourcesNeedingRefresh.has(source.id)) && (
                                <button
                                  className={`source-item__action ${
                                    sourcesNeedingRefresh.has(source.id)
                                      ? "source-item__action--needs-refresh"
                                      : ""
                                  }`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleRefresh(source);
                                  }}
                                  disabled={refreshingSourceId === source.id}
                                  title={
                                    sourcesNeedingRefresh.has(source.id)
                                      ? `Updates available: ${
                                          sourcesNeedingRefresh.get(source.id)!
                                            .files_added
                                        } new, ${
                                          sourcesNeedingRefresh.get(source.id)!
                                            .files_changed
                                        } changed, ${
                                          sourcesNeedingRefresh.get(source.id)!
                                            .files_deleted
                                        } deleted`
                                      : "Refresh"
                                  }
                                >
                                  <RefreshIcon
                                    width={14}
                                    height={14}
                                    className={
                                      refreshingSourceId === source.id
                                        ? "spinning"
                                        : ""
                                    }
                                  />
                                </button>
                              )}
                            {!isCloudOnly && (
                              <button
                                className="source-item__action source-item__action--delete"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleDelete(source);
                                }}
                                disabled={deletingSourceId === source.id}
                                title={
                                  source.is_cloud_source || source.synced_to_cloud
                                    ? "Delete from device and cloud"
                                    : "Delete"
                                }
                              >
                                <TrashIcon width={14} height={14} />
                              </button>
                            )}
                          </div>
                        </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
        <div className={`sources-panel__cloud-loading ${isLoadingCloudSources && !isLoading ? "visible" : ""}`}>
          <RefreshIcon className="spinning" width={12} height={12} />
          <span>Refreshing cloud sources...</span>
        </div>
      </div>

      {/* Source Detail Drawer */}
      <div
        ref={drawerRef}
        className={`source-drawer ${selectedSource ? "open" : ""}`}
      >
        {selectedSource && (
          <>
            <header className="source-drawer__header">
              <button
                className="source-drawer__close"
                onClick={() => {
                  setSelectedSource(null);
                  selectedSourceIdRef.current = null;
                }}
              >
                <ArrowLeftIcon width={16} height={16} />
              </button>
              <div className="source-drawer__title">
                {getSourceIcon(selectedSource)}
                {editingName ? (
                  <input
                    type="text"
                    className="source-drawer__name-input"
                    value={nameInput}
                    onChange={(e) => setNameInput(e.target.value)}
                    autoFocus
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        handleUpdateName(selectedSource.id, nameInput);
                      } else if (e.key === "Escape") {
                        setEditingName(false);
                      }
                    }}
                    onBlur={() => setEditingName(false)}
                  />
                ) : (
                  <span
                    className="source-drawer__name"
                    onClick={() => {
                      setNameInput(selectedSource.name);
                      setEditingName(true);
                    }}
                    title="Click to rename"
                  >
                    {selectedSource.name}
                  </span>
                )}
              </div>
            </header>

            <div className="source-drawer__meta">
              <span className="source-drawer__type">
                {selectedSource.source_type}
              </span>
              <span>{selectedSource.chunk_count} chunks</span>
              <span>{formatDate(selectedSource.updated_at)}</span>
            </div>

            {/* Folder Management */}
            <div className="source-drawer__folder">
              <label>Folder</label>
              {editingFolder ? (
                <div className="source-drawer__folder-edit">
                  <input
                    type="text"
                    value={folderInput}
                    onChange={(e) => setFolderInput(e.target.value)}
                    placeholder="Enter folder name..."
                    autoFocus
                    list="folder-suggestions"
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        handleUpdateFolder(
                          selectedSource.id,
                          folderInput.trim() || null
                        );
                      } else if (e.key === "Escape") {
                        setEditingFolder(false);
                      }
                    }}
                  />
                  <datalist id="folder-suggestions">
                    {existingFolders.map((f) => (
                      <option key={f} value={f} />
                    ))}
                  </datalist>
                  <button
                    className="source-drawer__folder-save"
                    onClick={() =>
                      handleUpdateFolder(
                        selectedSource.id,
                        folderInput.trim() || null
                      )
                    }
                  >
                    Save
                  </button>
                  <button
                    className="source-drawer__folder-cancel"
                    onClick={() => setEditingFolder(false)}
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  className="source-drawer__folder-value"
                  onClick={() => {
                    setFolderInput(selectedSource.folder || "");
                    setEditingFolder(true);
                  }}
                >
                  {selectedSource.folder ? (
                    <>
                      <FolderIcon width={12} height={12} />
                      {selectedSource.folder}
                    </>
                  ) : (
                    <span className="source-drawer__folder-none">
                      No folder
                    </span>
                  )}
                </button>
              )}
            </div>

            {(selectedSource.url || selectedSource.file_path) && (
              <div className="source-drawer__location">
                {selectedSource.url ? (
                  <button onClick={() => openUrl(selectedSource.url!)}>
                    {selectedSource.url}
                    <ExternalLinkIcon width={12} height={12} />
                  </button>
                ) : (
                  <span>{selectedSource.file_path}</span>
                )}
              </div>
            )}

            <div className="source-drawer__actions">
              {/* Show refresh button for URL sources or folder sources that need refresh */}
              {!selectedSource.is_cloud_source &&
                selectedSource.source_type !== "paste" &&
                (selectedSource.source_type === "url" ||
                  sourcesNeedingRefresh.has(selectedSource.id)) && (
                  <button
                    className={`source-drawer__action ${
                      sourcesNeedingRefresh.has(selectedSource.id)
                        ? "source-drawer__action--needs-refresh"
                        : ""
                    }`}
                    onClick={() => handleRefresh(selectedSource)}
                    disabled={refreshingSourceId === selectedSource.id}
                    title={
                      sourcesNeedingRefresh.has(selectedSource.id)
                        ? `${
                            sourcesNeedingRefresh.get(selectedSource.id)!
                              .files_added
                          } new, ${
                            sourcesNeedingRefresh.get(selectedSource.id)!
                              .files_changed
                          } changed, ${
                            sourcesNeedingRefresh.get(selectedSource.id)!
                              .files_deleted
                          } deleted`
                        : undefined
                    }
                  >
                    <RefreshIcon
                      width={14}
                      height={14}
                      className={
                        refreshingSourceId === selectedSource.id
                          ? "spinning"
                          : ""
                      }
                    />
                    {sourcesNeedingRefresh.has(selectedSource.id)
                      ? "Update Available"
                      : "Refresh"}
                  </button>
                )}
              <button
                className="source-drawer__action source-drawer__action--delete"
                onClick={() => handleDelete(selectedSource)}
                disabled={deletingSourceId === selectedSource.id}
              >
                <TrashIcon width={14} height={14} />
                Delete
              </button>
            </div>

            <div className="source-drawer__chunks">
              <div className="source-drawer__chunks-header">
                <h4>
                  {selectedSource.source_type === "url" && treeStats.pageCount > 0 ? (
                    <>
                      {treeStats.pageCount} pages · {selectedSource.chunk_count.toLocaleString()} chunks
                      <span className="source-drawer__chunks-avg">
                        (~{treeStats.avgChunksPerPage} per page)
                      </span>
                    </>
                  ) : (
                    <>Chunks ({selectedSource.chunk_count.toLocaleString()})</>
                  )}
                </h4>
                {fileTreeRoot && (
                  <div className="source-drawer__chunks-search">
                    <SearchIcon width={14} height={14} />
                    <input
                      type="text"
                      placeholder="Filter pages..."
                      value={drawerSearchQuery}
                      onChange={(e) => setDrawerSearchQuery(e.target.value)}
                    />
                    {drawerSearchQuery && (
                      <button
                        className="source-drawer__chunks-search-clear"
                        onClick={() => setDrawerSearchQuery("")}
                      >
                        ×
                      </button>
                    )}
                  </div>
                )}
              </div>

              <div className="source-drawer__chunks-list">
                {isLoadingChunks || isLoadingFileTree ? (
                  <div className="source-drawer__loading">
                    <div className="loading-spinner" />
                  </div>
                ) : fileTreeRoot ? (
                  flattenedRows.length > 0 ? (
                    /* Virtualized hierarchical folder tree view for large sources */
                    <div
                      ref={treeContainerRef}
                      className="file-tree file-tree--virtualized"
                    >
                      <div
                        style={{
                          height: `${rowVirtualizer.getTotalSize()}px`,
                          width: "100%",
                          position: "relative",
                        }}
                      >
                        {rowVirtualizer.getVirtualItems().map((virtualRow) => {
                          const row = flattenedRows[virtualRow.index];
                          if (!row) return null;

                          return (
                            <div
                              key={row.key}
                              style={{
                                position: "absolute",
                                top: 0,
                                left: 0,
                                width: "100%",
                                height: `${virtualRow.size}px`,
                                transform: `translateY(${virtualRow.start}px)`,
                              }}
                            >
                              {row.type === "folder" ? (
                                <div
                                  className={`file-tree__row ${excludedPaths.has(row.fullPath) ? "file-tree__row--excluded" : ""}`}
                                  style={{
                                    paddingLeft: `${row.depth * 16}px`,
                                  }}
                                >
                                  <button
                                    className="file-tree__folder-header"
                                    onClick={() => toggleTreePath(row.fullPath)}
                                  >
                                    <ChevronDownIcon
                                      width={14}
                                      height={14}
                                      className={`file-tree__chevron ${
                                        !row.isExpanded ? "collapsed" : ""
                                      }`}
                                    />
                                    {selectedSource?.source_type === "url" ? (
                                      <GlobeIcon
                                        width={14}
                                        height={14}
                                        className="file-tree__folder-icon file-tree__folder-icon--url"
                                      />
                                    ) : (
                                      <FolderIcon
                                        width={14}
                                        height={14}
                                        className="file-tree__folder-icon"
                                      />
                                    )}
                                    <span className="file-tree__name">
                                      {row.name}
                                    </span>
                                    <span className="file-tree__count">
                                      {row.chunkCount}
                                    </span>
                                  </button>
                                  {selectedSource?.source_type === "url" && selectedSource.url && (
                                    <button
                                      className="file-tree__link-btn"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        // Construct URL from base URL and folder path
                                        const folderPath = row.fullPath.replace('folder:', '');
                                        try {
                                          const baseUrl = new URL(selectedSource.url!);
                                          const fullUrl = `${baseUrl.origin}/${folderPath}`;
                                          openUrl(fullUrl);
                                        } catch {
                                          // Fallback if URL parsing fails
                                          openUrl(`${selectedSource.url}/${folderPath}`);
                                        }
                                      }}
                                      title="Open in browser"
                                    >
                                      <ExternalLinkIcon width={12} height={12} />
                                    </button>
                                  )}
                                  <button
                                    className={`file-tree__exclude-btn ${excludedPaths.has(row.fullPath) ? "file-tree__exclude-btn--excluded" : ""}`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleToggleExclusion(row.fullPath);
                                    }}
                                    disabled={togglingExclusion === row.fullPath}
                                    title={excludedPaths.has(row.fullPath)
                                      ? "Include in recommendations and chat (currently excluded)"
                                      : "Exclude from recommendations and chat"}
                                  >
                                    {togglingExclusion === row.fullPath ? (
                                      <div className="loading-spinner-small" />
                                    ) : excludedPaths.has(row.fullPath) ? (
                                      <EyeOffIcon width={12} height={12} />
                                    ) : (
                                      <EyeIcon width={12} height={12} />
                                    )}
                                  </button>
                                  <button
                                    className="file-tree__delete-btn"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleDeleteByDirectory(
                                        row.fullPath,
                                        row.chunkCount,
                                        true
                                      );
                                    }}
                                    disabled={deletingPath === row.fullPath}
                                    title={`Delete all ${row.chunkCount} chunks in this folder`}
                                  >
                                    {deletingPath === row.fullPath ? (
                                      <div className="loading-spinner-small" />
                                    ) : (
                                      <TrashIcon width={12} height={12} />
                                    )}
                                  </button>
                                </div>
                              ) : row.type === "file" ? (
                                <div
                                  className="file-tree__row"
                                  style={{
                                    paddingLeft: `${row.depth * 16}px`,
                                  }}
                                >
                                  <button
                                    className="file-tree__file-header"
                                    onClick={() => loadFileChunks(row.fullPath)}
                                    title={row.fullPath}
                                  >
                                    {row.isLoading ? (
                                      <div className="loading-spinner-small" />
                                    ) : (
                                      <ChevronDownIcon
                                        width={14}
                                        height={14}
                                        className={`file-tree__chevron ${
                                          !row.isExpanded ? "collapsed" : ""
                                        }`}
                                      />
                                    )}
                                    {selectedSource?.source_type === "url" ? (
                                      <GlobeIcon
                                        width={14}
                                        height={14}
                                        className="file-tree__file-icon file-tree__file-icon--url"
                                      />
                                    ) : (
                                      <FileIcon
                                        width={14}
                                        height={14}
                                        className="file-tree__file-icon"
                                      />
                                    )}
                                    <span className="file-tree__name">
                                      {row.name}
                                    </span>
                                    <span className="file-tree__count">
                                      {row.chunkCount}
                                    </span>
                                  </button>
                                  {selectedSource?.source_type === "url" && row.fullPath.startsWith("http") && (
                                    <button
                                      className="file-tree__link-btn"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        openUrl(row.fullPath);
                                      }}
                                      title="Open in browser"
                                    >
                                      <ExternalLinkIcon width={12} height={12} />
                                    </button>
                                  )}
                                  {/* Placeholder for eye icon to maintain consistent spacing with folders */}
                                  <div className="file-tree__icon-placeholder" />
                                  <button
                                    className="file-tree__delete-btn"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleDeleteByDirectory(
                                        row.fullPath,
                                        row.chunkCount,
                                        false
                                      );
                                    }}
                                    disabled={deletingPath === row.fullPath}
                                    title={`Delete all ${row.chunkCount} chunks from this file`}
                                  >
                                    {deletingPath === row.fullPath ? (
                                      <div className="loading-spinner-small" />
                                    ) : (
                                      <TrashIcon width={12} height={12} />
                                    )}
                                  </button>
                                </div>
                              ) : row.chunk ? (
                                <div
                                  className="chunk-preview chunk-preview--inline"
                                  style={{
                                    marginLeft: `${row.depth * 16 + 8}px`,
                                  }}
                                >
                                  <div className="chunk-preview__header">
                                    <span className="chunk-preview__index">
                                      #{(row.chunkIndex ?? 0) + 1}
                                    </span>
                                    <span className="chunk-preview__title">
                                      {row.chunk.heading || row.chunk.title}
                                    </span>
                                  </div>
                                  <p className="chunk-preview__content">
                                    {row.chunk.content.length > 150
                                      ? row.chunk.content.slice(0, 150) + "..."
                                      : row.chunk.content}
                                  </p>
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : drawerSearchQuery ? (
                    <p className="source-drawer__empty">
                      No pages matching "{drawerSearchQuery}"
                    </p>
                  ) : (
                    <p className="source-drawer__empty">
                      Failed to load file tree. Try refreshing the source.
                    </p>
                  )
                ) : sourceChunks.length > 0 ? (
                  /* Flat chunk view for small sources */
                  Object.entries(
                    sourceChunks.reduce((acc, chunk) => {
                      const relativePath = getRelativeChunkPath(
                        chunk.file_path,
                        selectedSource.file_path
                      );
                      if (!acc[relativePath]) {
                        acc[relativePath] = [];
                      }
                      acc[relativePath].push(chunk);
                      return acc;
                    }, {} as Record<string, typeof sourceChunks>)
                  ).map(([filePath, chunks]) => {
                    const normalized = normalizePath(filePath);
                    const lastSlash = normalized.lastIndexOf("/");
                    const dir =
                      lastSlash >= 0 ? normalized.slice(0, lastSlash) : "";
                    const fileName =
                      lastSlash >= 0
                        ? normalized.slice(lastSlash + 1)
                        : normalized;

                    return (
                      <div key={filePath} className="chunk-file-group">
                        <div className="chunk-file-group__header chunk-file-group__header--static">
                          <FileIcon
                            width={14}
                            height={14}
                            className="chunk-file-group__icon"
                          />
                          <span className="chunk-file-group__path truncate">
                            {dir ? (
                              <>
                                <span className="chunk-file-group__dir">
                                  {dir}/
                                </span>
                                <span className="chunk-file-group__name">
                                  {fileName}
                                </span>
                              </>
                            ) : (
                              <span className="chunk-file-group__name">
                                {fileName}
                              </span>
                            )}
                          </span>
                          <span className="chunk-file-group__count">
                            {chunks.length}
                          </span>
                        </div>
                        <div className="chunk-file-group__items">
                          {chunks.map((chunk, index) => (
                            <div key={chunk.id} className="chunk-preview">
                              <div className="chunk-preview__header">
                                <span className="chunk-preview__index">
                                  #{index + 1}
                                </span>
                                <span className="chunk-preview__title">
                                  {chunk.heading || chunk.title}
                                </span>
                              </div>
                              <p className="chunk-preview__content">
                                {chunk.content.length > 150
                                  ? chunk.content.slice(0, 150) + "..."
                                  : chunk.content}
                              </p>
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  })
                ) : (
                  <p className="source-drawer__empty">No chunks found</p>
                )}
              </div>
            </div>
          </>
        )}
      </div>

    </div>
  );
};

export default SourcesPanel;
