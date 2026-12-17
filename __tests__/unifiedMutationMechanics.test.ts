import { describe, expect, it } from "bun:test";

/**
 * Unified mutation mechanics (webapp + tauri):
 *
 * Both clients must use the identical WebSocket-first mutation flow so that
 * Postgres (populated by the server's `handle_mutation`) is the single
 * source of truth and realtime broadcast is symmetric in both directions:
 *
 *   sendMutation(msg):
 *     1. enrich with device_id / client_ts / mutation_id / origin_connection_id
 *     2. durably enqueue in local queue (IDB on web, sqlite on desktop)
 *     3. if WS is open: send; on success remove from queue
 *     4. if WS is not open: leave in queue; flushMutationQueue will drain
 *        on WS (re)connect.
 *
 * HTTP `/api/sync/user-data` (and `/api/sync/talk-tracks/push`) continue to
 * exist server-side for bootstrap and catch-up, but clients must not route
 * per-mutation writes through them.
 */

const syncEngineSrc = await Bun.file("src/lib/syncEngine.ts").text();
const tauriRealtimeSrc = await Bun.file("src-tauri/src/realtime.rs").text();
const serverRealtimeSrc = await Bun.file("server/src/realtime.rs").text();

function sliceBetween(src: string, start: string, end: string): string {
  const s = src.indexOf(start);
  if (s < 0) return "";
  const e = src.indexOf(end, s + start.length);
  return e < 0 ? src.slice(s) : src.slice(s, e);
}

describe("Unified mutation mechanics", () => {
  describe("webapp sendMutation (src/lib/syncEngine.ts)", () => {
    const body = sliceBetween(
      syncEngineSrc,
      "async sendMutation(",
      "// -----------------------------------------------------------------------\n  // Full sync via HTTP",
    );

    it("enriches the message with client metadata", () => {
      expect(body).toContain("message.device_id = this.deviceId");
      expect(body).toContain("message.client_ts = Date.now()");
      expect(body).toContain("message.mutation_id = crypto.randomUUID()");
      expect(body).toContain("message.origin_connection_id = this.connectionId");
    });

    it("durably enqueues before attempting to send", () => {
      const enqueueIdx = body.indexOf("this.enqueueMutation(payload, ownerContext)");
      const wsIdx = body.indexOf("this.wsReady && this.ws");
      expect(enqueueIdx).toBeGreaterThan(0);
      expect(wsIdx).toBeGreaterThan(enqueueIdx);
    });

    it("sends via WebSocket when ready", () => {
      expect(body).toContain("this.ws.send(payload)");
    });

    it("removes the mutation from the queue only after successful WS send", () => {
      expect(body).toContain('logQueueOp("delivered"');
      expect(body).toContain("db.del(db.STORE_MUTATION_QUEUE");
    });

    it("does not route per-mutation writes through HTTP", () => {
      expect(body).not.toContain("pushMutationViaHttp");
      expect(body).not.toContain("pushTalkTrackViaHttp");
      expect(body).not.toContain("http-fallback-delivered");
    });

    it("leaves the mutation queued when the WebSocket is not ready", () => {
      expect(body).toContain("queued-for-ws");
    });
  });

  describe("webapp has no per-mutation HTTP push helpers", () => {
    it("removes pushMutationViaHttp", () => {
      expect(syncEngineSrc).not.toContain("pushMutationViaHttp");
    });

    it("removes pushTalkTrackViaHttp", () => {
      expect(syncEngineSrc).not.toContain("pushTalkTrackViaHttp");
    });
  });

  describe("webapp flushMutationQueue drains over WebSocket", () => {
    const body = sliceBetween(syncEngineSrc, "private async flushMutationQueue()", "private logQueueOp");

    it("gates on wsReady and ws.OPEN", () => {
      expect(body).toContain("this.wsReady");
      expect(body).toContain("WebSocket.OPEN");
    });

    it("sends queued payloads over the WebSocket", () => {
      expect(body).toContain("this.ws.send(item.payload)");
    });

    it("removes successfully sent mutations from the queue", () => {
      expect(body).toContain("db.del(db.STORE_MUTATION_QUEUE");
    });
  });

  describe("tauri send_mutation (src-tauri/src/realtime.rs)", () => {
    it("uses the WebSocket outbound channel", () => {
      const body = sliceBetween(
        tauriRealtimeSrc,
        "async fn send_mutation_with_state(",
        "async fn flush_pending_mutations_with_state(",
      );
      expect(body).toContain("state.outbound_tx");
      expect(body).toContain("sender.try_send");
    });

    it("queues pending mutations when the WebSocket is unavailable", () => {
      const body = sliceBetween(
        tauriRealtimeSrc,
        "async fn send_mutation_with_state(",
        "async fn flush_pending_mutations_with_state(",
      );
      expect(body).toContain("queue_pending_mutation");
    });

    it("flushes pending mutations on reconnect", () => {
      expect(tauriRealtimeSrc).toContain("flush_pending_mutations(handle).await");
    });

    it("enriches outgoing mutations with client metadata", () => {
      const body = sliceBetween(
        tauriRealtimeSrc,
        "async fn enrich_outgoing_mutation(",
        "async fn flush_pending_mutations(",
      );
      expect(body).toContain("mutation_id: Some(Uuid::new_v4().to_string())");
      expect(body).toContain("device_id");
      expect(body).toContain("client_ts: Some(now)");
      expect(body).toContain("origin_connection_id: connection_id");
    });
  });

  describe("server authoritative path (server/src/realtime.rs)", () => {
    it("routes every WS mutation through handle_mutation", () => {
      expect(serverRealtimeSrc).toContain("sync_msg.is_user_mutation() || sync_msg.is_vault_mutation()");
      expect(serverRealtimeSrc).toContain("handle_mutation(");
    });

    it("fans out to the local hub and cross-instance via LISTEN/NOTIFY", () => {
      expect(serverRealtimeSrc).toContain("hub.broadcast_to_vault");
      expect(serverRealtimeSrc).toContain("notify_realtime_broadcast_scope_from_instance");
    });
  });

  describe("mutation envelope parity", () => {
    const webappBody = sliceBetween(
      syncEngineSrc,
      "async sendMutation(",
      "// -----------------------------------------------------------------------\n  // Full sync via HTTP",
    );
    const tauriBody = sliceBetween(
      tauriRealtimeSrc,
      "async fn enrich_outgoing_mutation(",
      "async fn flush_pending_mutations(",
    );

    it("both clients stamp mutation_id", () => {
      expect(webappBody).toContain("message.mutation_id = crypto.randomUUID()");
      expect(tauriBody).toContain("Uuid::new_v4().to_string()");
    });

    it("both clients stamp device_id", () => {
      expect(webappBody).toContain("message.device_id = this.deviceId");
      expect(tauriBody).toContain("device_id");
    });

    it("both clients stamp client_ts", () => {
      expect(webappBody).toContain("message.client_ts = Date.now()");
      expect(tauriBody).toContain("client_ts: Some(now)");
    });

    it("both clients stamp origin_connection_id", () => {
      expect(webappBody).toContain("message.origin_connection_id = this.connectionId");
      expect(tauriBody).toContain("origin_connection_id: connection_id");
    });
  });
});
