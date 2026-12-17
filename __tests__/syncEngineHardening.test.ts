import { describe, expect, it } from "bun:test";

/**
 * Tests for SH-006: WebSocket lifecycle and mutation flushing hardening.
 *
 * Since the SyncEngine is tightly coupled to WebSocket and IndexedDB (browser
 * APIs), these tests validate the behavioral contracts via structural analysis
 * of the sync engine source code. Integration testing of the actual WebSocket
 * lifecycle requires a browser environment (covered by manual QA).
 */

// Read the sync engine source for contract verification
const syncEngineSrc = await Bun.file("src/lib/syncEngine.ts").text();

describe("SH-006: WebSocket lifecycle and mutation flushing", () => {
  describe("ready state gating", () => {
    it("tracks authenticated state", () => {
      expect(syncEngineSrc).toContain("private authenticated = false");
    });

    it("tracks wsReady state (authenticated + subscribed)", () => {
      expect(syncEngineSrc).toContain("private wsReady = false");
    });

    it("sets authenticated on auth_ok", () => {
      expect(syncEngineSrc).toContain('case "auth_ok":');
      expect(syncEngineSrc).toContain("this.authenticated = true");
    });

    it("marks wsReady only after authenticated AND all vaults subscribed", () => {
      expect(syncEngineSrc).toContain("this.authenticated && this.pendingVaults.size === 0");
      expect(syncEngineSrc).toContain("this.wsReady = true");
    });

    it("resets ready state on WebSocket close", () => {
      // onclose handler must reset both flags
      const oncloseSection = syncEngineSrc.slice(
        syncEngineSrc.indexOf("this.ws.onclose = () =>"),
        syncEngineSrc.indexOf("this.ws.onerror"),
      );
      expect(oncloseSection).toContain("this.authenticated = false");
      expect(oncloseSection).toContain("this.wsReady = false");
    });

    it("resets ready state on auth_error", () => {
      const authErrorIdx = syncEngineSrc.indexOf('case "auth_error"');
      const nextCaseIdx = syncEngineSrc.indexOf("case ", authErrorIdx + 20);
      const section = syncEngineSrc.slice(authErrorIdx, nextCaseIdx);
      expect(section).toContain("this.authenticated = false");
      expect(section).toContain("this.wsReady = false");
    });

    it("resets ready state on new connection", () => {
      const connectMethod = syncEngineSrc.slice(
        syncEngineSrc.indexOf("private connect("),
        syncEngineSrc.indexOf("private handleMessage("),
      );
      expect(connectMethod).toContain("this.authenticated = false");
      expect(connectMethod).toContain("this.wsReady = false");
      expect(connectMethod).toContain("this.subscribedVaults.clear()");
    });

    it("resets ready state on destroy", () => {
      const destroyMethod = syncEngineSrc.slice(
        syncEngineSrc.indexOf("destroy(): void"),
        syncEngineSrc.indexOf("/** Subscribe to sync status"),
      );
      expect(destroyMethod).toContain("this.authenticated = false");
      expect(destroyMethod).toContain("this.wsReady = false");
    });
  });

  describe("queue-first mutation persistence", () => {
    it("always enqueues mutation before attempting send", () => {
      const sendMethod = syncEngineSrc.slice(
        syncEngineSrc.indexOf("async sendMutation("),
        syncEngineSrc.indexOf("/**\n   * Convert a WebSocket-style mutation"),
      );
      const enqueueIdx = sendMethod.indexOf(
        "await this.enqueueMutation(payload, ownerContext)",
      );
      const sendIdx = sendMethod.indexOf("this.ws.send(payload)");
      expect(enqueueIdx).toBeGreaterThan(-1);
      expect(sendIdx).toBeGreaterThan(-1);
      // Enqueue happens before send attempt
      expect(enqueueIdx).toBeLessThan(sendIdx);
    });

    it("enriches mutations with device_id, client_ts, mutation_id", () => {
      const sendMethod = syncEngineSrc.slice(
        syncEngineSrc.indexOf("async sendMutation("),
        syncEngineSrc.indexOf("/**\n   * Convert a WebSocket-style mutation"),
      );
      expect(sendMethod).toContain("message.device_id = this.deviceId");
      expect(sendMethod).toContain("message.client_ts = Date.now()");
      expect(sendMethod).toContain("message.mutation_id = crypto.randomUUID()");
    });

    it("only sends over WS when wsReady is true", () => {
      const sendMethod = syncEngineSrc.slice(
        syncEngineSrc.indexOf("async sendMutation("),
        syncEngineSrc.indexOf("/**\n   * Convert a WebSocket-style mutation"),
      );
      expect(sendMethod).toContain("if (this.wsReady && this.ws && this.ws.readyState === WebSocket.OPEN)");
    });

    it("removes mutation from queue only after successful send", () => {
      const sendMethod = syncEngineSrc.slice(
        syncEngineSrc.indexOf("async sendMutation("),
        syncEngineSrc.indexOf("/**\n   * Convert a WebSocket-style mutation"),
      );
      // Deletion from queue happens after ws.send succeeds
      expect(sendMethod).toContain("await db.del(db.STORE_MUTATION_QUEUE, queuedId)");
    });
  });

  describe("reconnect flush behavior", () => {
    it("flushMutationQueue checks wsReady before flushing", () => {
      const flushMethod = syncEngineSrc.slice(
        syncEngineSrc.indexOf("private async flushMutationQueue"),
        syncEngineSrc.indexOf("// -----\n", syncEngineSrc.indexOf("private async flushMutationQueue") + 100),
      );
      expect(flushMethod).toContain("if (!this.wsReady");
    });

    it("prevents concurrent flushes", () => {
      expect(syncEngineSrc).toContain("private flushing = false");
      const flushMethod = syncEngineSrc.slice(
        syncEngineSrc.indexOf("private async flushMutationQueue"),
        syncEngineSrc.indexOf("// -----\n", syncEngineSrc.indexOf("private async flushMutationQueue") + 100),
      );
      expect(flushMethod).toContain("if (this.flushing) return");
      expect(flushMethod).toContain("this.flushing = true");
      // Resets flushing at the end
      expect(flushMethod).toContain("this.flushing = false");
    });

    it("re-checks connection state during flush loop", () => {
      const flushMethod = syncEngineSrc.slice(
        syncEngineSrc.indexOf("private async flushMutationQueue"),
        syncEngineSrc.indexOf("// -----\n", syncEngineSrc.indexOf("private async flushMutationQueue") + 100),
      );
      // Inner loop re-checks ready state
      expect(flushMethod).toContain("if (!this.wsReady || !this.ws || this.ws.readyState !== WebSocket.OPEN)");
    });

    it("replays queue in FIFO order (getAll returns in insertion order)", () => {
      const flushMethod = syncEngineSrc.slice(
        syncEngineSrc.indexOf("private async flushMutationQueue"),
        syncEngineSrc.indexOf("// -----\n", syncEngineSrc.indexOf("private async flushMutationQueue") + 100),
      );
      // Reads only this authenticated owner's rows in insertion order.
      expect(flushMethod).toContain("db.getQueuedMutationsOrdered(ownerContext)");
      // Iterates with for...of (preserves order)
      expect(flushMethod).toContain("for (const item of queued)");
    });

    it("flush only triggered after wsReady (in subscribed handler)", () => {
      const subscribedCase = syncEngineSrc.slice(
        syncEngineSrc.indexOf('case "subscribed"'),
        syncEngineSrc.indexOf('case "pong"'),
      );
      // flushMutationQueue is called after wsReady is set
      const readyIdx = subscribedCase.indexOf("this.wsReady = true");
      const flushIdx = subscribedCase.indexOf("this.flushMutationQueue()");
      expect(readyIdx).toBeGreaterThan(-1);
      expect(flushIdx).toBeGreaterThan(-1);
      expect(readyIdx).toBeLessThan(flushIdx);
    });

    it("extracts mutation_id from queued items for idempotency tracking", () => {
      const flushMethod = syncEngineSrc.slice(
        syncEngineSrc.indexOf("private async flushMutationQueue"),
        syncEngineSrc.indexOf("// -----\n", syncEngineSrc.indexOf("private async flushMutationQueue") + 100),
      );
      expect(flushMethod).toContain("parsed.mutation_id");
    });
  });

  describe("structured logging", () => {
    it("has a logQueueOp helper for structured queue logs", () => {
      expect(syncEngineSrc).toContain("private logQueueOp(op: string, mutationId: string)");
      expect(syncEngineSrc).toContain("[syncEngine:queue]");
    });

    it("logs queue length and flush attempts", () => {
      expect(syncEngineSrc).toContain("[syncEngine:flush]");
      expect(syncEngineSrc).toContain("queueLength=");
      expect(syncEngineSrc).toContain("attempt=");
    });

    it("logs delivered count and last server seq on flush completion", () => {
      expect(syncEngineSrc).toContain("delivered=");
      expect(syncEngineSrc).toContain("failed=");
      expect(syncEngineSrc).toContain("lastSeq=");
    });

    it("logs on enqueue, delivery, and send failure", () => {
      expect(syncEngineSrc).toContain('"enqueue"');
      expect(syncEngineSrc).toContain('"delivered"');
      expect(syncEngineSrc).toContain('"send-failed"');
    });

    it("logs flush-delivered and flush-send-failed for reconnect replays", () => {
      expect(syncEngineSrc).toContain('"flush-delivered"');
      expect(syncEngineSrc).toContain('"flush-send-failed"');
    });

    it("tracks flush attempt counter", () => {
      expect(syncEngineSrc).toContain("private flushAttempts = 0");
      expect(syncEngineSrc).toContain("this.flushAttempts++");
    });
  });
});
