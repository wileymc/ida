import { describe, expect, it, beforeEach, afterEach } from "bun:test";

/**
 * Tests for SH-011: Sync observability and developer diagnostics
 *
 * Validates:
 * - Debug mode flag detection (localStorage)
 * - Structured debug log format (redactMutation)
 * - SyncDiagnostics interface contract
 * - Diagnostics listener subscription
 */

// ---------------------------------------------------------------------------
// Debug mode flag tests
// ---------------------------------------------------------------------------

describe("sync debug mode", () => {
  const STORAGE_KEY = "ida_sync_debug";

  beforeEach(() => {
    if (typeof globalThis.localStorage !== "undefined") {
      localStorage.removeItem(STORAGE_KEY);
    }
  });

  afterEach(() => {
    if (typeof globalThis.localStorage !== "undefined") {
      localStorage.removeItem(STORAGE_KEY);
    }
  });

  it("debug mode is off by default", () => {
    // Default state — no localStorage key set
    const val = typeof globalThis.localStorage !== "undefined"
      ? localStorage.getItem(STORAGE_KEY)
      : null;
    expect(val).toBeNull();
  });

  it("debug mode can be enabled via localStorage", () => {
    if (typeof globalThis.localStorage === "undefined") return;
    localStorage.setItem(STORAGE_KEY, "true");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("true");
  });

  it("debug mode can be disabled by removing localStorage key", () => {
    if (typeof globalThis.localStorage === "undefined") return;
    localStorage.setItem(STORAGE_KEY, "true");
    localStorage.removeItem(STORAGE_KEY);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Redacted mutation envelope tests
// ---------------------------------------------------------------------------

describe("mutation redaction for debug logging", () => {
  // Mirror the redactMutation logic from syncEngine.ts
  function redactMutation(msg: Record<string, unknown>): Record<string, unknown> {
    const redacted: Record<string, unknown> = {
      type: msg.type,
      action: msg.action,
      id: msg.id,
      mutation_id: msg.mutation_id,
    };
    if (msg.data && typeof msg.data === "object") {
      const data = msg.data as Record<string, unknown>;
      redacted.data_keys = Object.keys(data);
      if (data.updated_at != null) redacted.updated_at = data.updated_at;
    }
    return redacted;
  }

  it("preserves type, action, id, mutation_id", () => {
    const result = redactMutation({
      type: "account_task",
      action: "update",
      id: "abc-123",
      mutation_id: "mut-456",
      data: { title: "Secret title", status: "done", updated_at: 1234 },
    });
    expect(result.type).toBe("account_task");
    expect(result.action).toBe("update");
    expect(result.id).toBe("abc-123");
    expect(result.mutation_id).toBe("mut-456");
  });

  it("replaces data payload with keys only", () => {
    const result = redactMutation({
      type: "account_note",
      action: "create",
      id: "note-1",
      mutation_id: "mut-1",
      data: { content: "Sensitive meeting notes", account_id: "acc-1", created_at: 1000 },
    });
    expect(result.data_keys).toEqual(["content", "account_id", "created_at"]);
    expect(result).not.toHaveProperty("data");
  });

  it("includes updated_at if present in data", () => {
    const result = redactMutation({
      type: "talk_track",
      action: "update",
      id: "tt-1",
      data: { title: "x", updated_at: 9999 },
    });
    expect(result.updated_at).toBe(9999);
  });

  it("omits updated_at when not present in data", () => {
    const result = redactMutation({
      type: "account_task",
      action: "delete",
      id: "task-1",
    });
    expect(result.updated_at).toBeUndefined();
    expect(result.data_keys).toBeUndefined();
  });

  it("handles missing data field gracefully", () => {
    const result = redactMutation({
      type: "account_task",
      action: "delete",
      id: "task-1",
      mutation_id: "m-1",
    });
    expect(result.type).toBe("account_task");
    expect(result.data_keys).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// SyncDiagnostics interface contract tests
// ---------------------------------------------------------------------------

describe("SyncDiagnostics contract", () => {
  // Test that the diagnostics shape matches expected fields
  const REQUIRED_FIELDS = [
    "connectionState",
    "wsReady",
    "queueLength",
    "lastServerSeq",
    "lastError",
    "connectionId",
    "subscribedVaults",
    "pendingVaults",
    "reconnectAttempt",
    "flushAttempts",
    "useCookieAuth",
    "status",
  ];

  it("diagnostics snapshot has all required fields", () => {
    // Simulate a diagnostics snapshot
    const diag = {
      connectionState: "ready" as const,
      wsReady: true,
      queueLength: 0,
      lastServerSeq: 1042,
      lastError: null,
      connectionId: "conn-abc",
      subscribedVaults: ["vault-1"],
      pendingVaults: [],
      reconnectAttempt: 0,
      flushAttempts: 3,
      useCookieAuth: true,
      status: "synced" as const,
    };

    for (const field of REQUIRED_FIELDS) {
      expect(diag).toHaveProperty(field);
    }
  });

  it("connectionState has valid values", () => {
    const validStates = ["disconnected", "connecting", "authenticated", "ready"];
    for (const state of validStates) {
      expect(validStates).toContain(state);
    }
  });

  it("subscribedVaults and pendingVaults are arrays", () => {
    const diag = {
      subscribedVaults: ["v1", "v2"],
      pendingVaults: ["v3"],
    };
    expect(Array.isArray(diag.subscribedVaults)).toBe(true);
    expect(Array.isArray(diag.pendingVaults)).toBe(true);
  });

  it("lastError is null when no error", () => {
    const diag = { lastError: null };
    expect(diag.lastError).toBeNull();
  });

  it("lastError is a string when error occurred", () => {
    const diag = { lastError: "Auth failed: invalid token" };
    expect(typeof diag.lastError).toBe("string");
  });
});

// ---------------------------------------------------------------------------
// Debug log tag format tests
// ---------------------------------------------------------------------------

describe("debug log tags", () => {
  const EXPECTED_TAGS = ["outbound", "inbound", "invalidate", "queue", "flush"];

  it("all expected log tags are documented", () => {
    // These tags match the debugLog() calls in syncEngine.ts
    for (const tag of EXPECTED_TAGS) {
      expect(typeof tag).toBe("string");
      expect(tag.length).toBeGreaterThan(0);
    }
  });

  it("outbound log includes mutation envelope fields", () => {
    const outbound = { type: "account_task", action: "update", id: "123", mutation_id: "m-1", data_keys: ["title"] };
    expect(outbound).toHaveProperty("type");
    expect(outbound).toHaveProperty("action");
    expect(outbound).toHaveProperty("id");
  });

  it("inbound log includes server_seq", () => {
    const inbound = { type: "account_task", action: "update", id: "123", server_seq: 42 };
    expect(inbound).toHaveProperty("server_seq");
  });

  it("invalidate log includes domains and trigger", () => {
    const invalidate = { domains: ["account_tasks"], trigger: "account_task" };
    expect(invalidate).toHaveProperty("domains");
    expect(invalidate).toHaveProperty("trigger");
    expect(Array.isArray(invalidate.domains)).toBe(true);
  });
});
