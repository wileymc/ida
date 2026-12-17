import { useState } from "react";
import { VectorDbStats } from "../types";

export function useDocumentation() {
  const [dbStats, setDbStats] = useState<VectorDbStats>({
    total_chunks: 0,
    total_files: 0,
    is_indexed: false,
  });
  const [indexingStatus, setIndexingStatus] = useState("");
  const [isIndexing, setIsIndexing] = useState(false);
  const [urlToIngest, setUrlToIngest] = useState("");
  const [maxPagesToIngest, setMaxPagesToIngest] = useState("100");
  const [pasteTitle, setPasteTitle] = useState("");
  const [pasteText, setPasteText] = useState("");

  return {
    dbStats,
    setDbStats,
    indexingStatus,
    setIndexingStatus,
    isIndexing,
    setIsIndexing,
    urlToIngest,
    setUrlToIngest,
    maxPagesToIngest,
    setMaxPagesToIngest,
    pasteTitle,
    setPasteTitle,
    pasteText,
    setPasteText,
  };
}
