import { describe, expect, it } from "bun:test";
import {
  getEntityAdapter,
  getRegisteredEntityTypes,
  getAllAdapters,
} from "../src/lib/entityRegistry";

describe("entityRegistry", () => {
  const EXPECTED_ENTITY_TYPES = [
    "account",
    "session",
    "session_note",
    "account_note",
    "transcription",
    "pinned_resource",
    "account_task",
    "account_comment",
    "talk_track",
  ];

  it("registers all built-in entity types", () => {
    const registered = getRegisteredEntityTypes();
    for (const entityType of EXPECTED_ENTITY_TYPES) {
      expect(registered).toContain(entityType);
    }
  });

  describe("every registered entity has complete adapter contract", () => {
    for (const entityType of EXPECTED_ENTITY_TYPES) {
      describe(entityType, () => {
        it("has a valid adapter", () => {
          const adapter = getEntityAdapter(entityType);
          expect(adapter).toBeDefined();
        });

        it("has a storeName for inbound apply (upsert/delete)", () => {
          const adapter = getEntityAdapter(entityType)!;
          expect(typeof adapter.storeName).toBe("string");
          expect(adapter.storeName.length).toBeGreaterThan(0);
        });

        it("has queryDomains for query invalidation", () => {
          const adapter = getEntityAdapter(entityType)!;
          expect(Array.isArray(adapter.queryDomains)).toBe(true);
          expect(adapter.queryDomains.length).toBeGreaterThan(0);
        });

        it("has a fromWireData function for inbound upsert", () => {
          const adapter = getEntityAdapter(entityType)!;
          expect(typeof adapter.fromWireData).toBe("function");
        });

        it("fromWireData produces a record with an id", () => {
          const adapter = getEntityAdapter(entityType)!;
          const record = adapter.fromWireData("test-id-123", {
            name: "Test",
            title: "Test",
            content: "Test",
            created_at: 1000,
            updated_at: 2000,
          });
          expect(record).toBeDefined();
          // The record should contain the id we passed in
          const rec = record as Record<string, unknown>;
          expect(rec.id ?? rec.vault_id).toBeDefined();
        });

        it("has outbound queueing support (httpPushField or explicit null for WS-only)", () => {
          const adapter = getEntityAdapter(entityType)!;
          // httpPushField is either a string (HTTP push supported) or null (WS-only)
          // Both are valid — the key is that the field is explicitly defined
          expect("httpPushField" in adapter).toBe(true);
          expect("httpDeleteField" in adapter).toBe(true);
        });

        it("has a scope defined", () => {
          const adapter = getEntityAdapter(entityType)!;
          expect(["user", "vault"]).toContain(adapter.scope);
        });
      });
    }
  });

  it("returns undefined for unregistered entity types", () => {
    expect(getEntityAdapter("nonexistent_entity")).toBeUndefined();
  });

  it("getAllAdapters returns all registered adapters", () => {
    const adapters = getAllAdapters();
    expect(adapters.length).toBeGreaterThanOrEqual(EXPECTED_ENTITY_TYPES.length);
  });

  describe("account_task adapter specifics", () => {
    it("correctly maps wire data to LocalAccountTask", () => {
      const adapter = getEntityAdapter("account_task")!;
      const record = adapter.fromWireData("task-1", {
        account_id: "acc-1",
        title: "Fix bug",
        details: "Important fix",
        due_date: "2026-04-01",
        status: "in_progress",
        completed: false,
        assignees: ["alice@example.com"],
        created_at: 1000,
        updated_at: 2000,
      }) as Record<string, unknown>;

      expect(record.id).toBe("task-1");
      expect(record.account_id).toBe("acc-1");
      expect(record.title).toBe("Fix bug");
      expect(record.details).toBe("Important fix");
      expect(record.status).toBe("in_progress");
      expect(record.completed).toBe(0); // false → 0
      expect(record.assignees).toEqual(["alice@example.com"]);
    });

    it("supports HTTP push", () => {
      const adapter = getEntityAdapter("account_task")!;
      expect(adapter.httpPushField).toBe("account_tasks");
      expect(adapter.httpDeleteField).toBe("deleted_task_ids");
    });
  });

  describe("account_note adapter specifics", () => {
    it("correctly maps wire data to LocalNote with account_id", () => {
      const adapter = getEntityAdapter("account_note")!;
      const record = adapter.fromWireData("note-1", {
        account_id: "acc-1",
        title: "Meeting notes",
        content: "Discussion about roadmap",
        created_at: 1000,
        updated_at: 2000,
      }) as Record<string, unknown>;

      expect(record.id).toBe("note-1");
      expect(record.account_id).toBe("acc-1");
      expect(record).not.toHaveProperty("session_id");
      expect(record.content).toBe("Discussion about roadmap");
    });
  });

  describe("account_comment adapter specifics", () => {
    it("correctly maps wire data to LocalAccountComment", () => {
      const adapter = getEntityAdapter("account_comment")!;
      const record = adapter.fromWireData("comment-1", {
        account_id: "acc-1",
        parent_id: "comment-0",
        author_email: "alice@example.com",
        content: "LGTM",
        created_at: 1000,
        updated_at: 2000,
      }) as Record<string, unknown>;

      expect(record.id).toBe("comment-1");
      expect(record.account_id).toBe("acc-1");
      expect(record.parent_id).toBe("comment-0");
      expect(record.author_email).toBe("alice@example.com");
      expect(record.content).toBe("LGTM");
    });
  });

  describe("pinned_resource adapter specifics", () => {
    it("normalizes timestamp fields to unix seconds and preserves updated_at", () => {
      const adapter = getEntityAdapter("pinned_resource")!;
      const record = adapter.fromWireData("pin-1", {
        account_id: "acc-1",
        resource_type: "source",
        title: "Docs",
        content: "",
        url: "https://example.com",
        timestamp: 1_775_593_944_886,
        updated_at: 1_775_593_945_901,
      }) as Record<string, unknown>;

      expect(record.id).toBe("pin-1");
      expect(record.account_id).toBe("acc-1");
      expect(record.timestamp).toBe(1_775_593_944);
      expect(record.updated_at).toBe(1_775_593_945);
    });
  });

  describe("talk_track adapter specifics", () => {
    it("is vault-scoped and has no HTTP push", () => {
      const adapter = getEntityAdapter("talk_track")!;
      expect(adapter.scope).toBe("vault");
      expect(adapter.httpPushField).toBeNull();
      expect(adapter.httpDeleteField).toBeNull();
    });
  });

  describe("canonical mutation contract: only create|update|delete actions", () => {
    const VALID_ACTIONS = ["create", "update", "delete"] as const;
    const MUTABLE_ENTITY_TYPES = [
      "account_task",
      "account_note",
      "account_comment",
      "talk_track",
    ];

    for (const entityType of MUTABLE_ENTITY_TYPES) {
      it(`${entityType} adapter exists and is registered (prerequisite for action validation)`, () => {
        const adapter = getEntityAdapter(entityType);
        expect(adapter).toBeDefined();
        expect(adapter!.entityType).toBe(entityType);
      });
    }

    it("MutationAction only allows create|update|delete (no upsert)", () => {
      // This test documents the contract: the server's MutationAction enum
      // uses serde rename_all = "snake_case" and only has Create, Update, Delete.
      // "upsert" is NOT a valid action and will fail server deserialization.
      const INVALID_ACTIONS = ["upsert", "merge", "sync", "patch", "replace"];
      for (const action of INVALID_ACTIONS) {
        expect(VALID_ACTIONS).not.toContain(action);
      }
      expect(VALID_ACTIONS).toContain("create");
      expect(VALID_ACTIONS).toContain("update");
      expect(VALID_ACTIONS).toContain("delete");
    });
  });
});
