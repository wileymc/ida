type SqlValue = string | number | null;

/** Preserve record order and omitted-column defaults, even for mixed shapes. */
export function buildInsertBatches(table: string, records: Record<string, SqlValue>[]) {
  const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;
  const batches: Array<{ sql: string; bind: SqlValue[] }> = [];
  for (let offset = 0; offset < records.length;) {
    const columns = Object.keys(records[offset]);
    if (!columns.length) throw new Error("Cannot insert an empty record");
    const shape = JSON.stringify(columns);
    const maxRows = Math.max(1, Math.min(100, Math.floor(900 / columns.length)));
    const rows: Record<string, SqlValue>[] = [];
    while (offset < records.length && rows.length < maxRows &&
           JSON.stringify(Object.keys(records[offset])) === shape) {
      rows.push(records[offset++]);
    }
    batches.push({
      sql: `INSERT OR REPLACE INTO ${quote(table)} (${columns.map(quote).join(", ")}) VALUES ${rows.map(() => `(${columns.map(() => "?").join(", ")})`).join(", ")}`,
      bind: rows.flatMap((row) => columns.map((column) => row[column])),
    });
  }
  return batches;
}

/** One statement is one atomic worker operation: local edits cannot interleave
 * between the timestamp comparison and the write. Keep batches small enough
 * for page queries and realtime messages to run between them. */
export function buildSyncBatch(
  table: "transcriptions" | "account_comments",
  records: Record<string, SqlValue>[],
): { sql: string; bind: SqlValue[] } | null {
  if (!records.length) return null;
  const columns = table === "transcriptions"
    ? ["id", "session_id", "speaker", "content", "timestamp"]
    : ["id", "account_id", "parent_id", "author_email", "content", "created_at", "updated_at"];
  const timestamp = table === "transcriptions" ? "timestamp" : "updated_at";
  const seconds = (expression: string) =>
    `(CASE WHEN ${expression} > 100000000000 THEN CAST(${expression} / 1000 AS INTEGER) ELSE CAST(${expression} AS INTEGER) END)`;
  return {
    sql: `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${records.map(() => `(${columns.map(() => "?").join(", ")})`).join(", ")}
      ON CONFLICT(id) DO UPDATE SET ${columns.filter((column) => column !== "id").map((column) => `${column} = excluded.${column}`).join(", ")}
      WHERE ${table}.${timestamp} IS NULL OR ${seconds(`excluded.${timestamp}`)} > ${seconds(`${table}.${timestamp}`)}`,
    bind: records.flatMap((record) => columns.map((column) => record[column] ?? null)),
  };
}
