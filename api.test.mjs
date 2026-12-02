import assert from "node:assert/strict";
import test from "node:test";
import { requestStats } from "./public/api.js";
import { STATS_PROTOCOL_VERSION, EXTENSION_RELOAD_REQUIRED } from "./stats-protocol.mjs";

function replyFromWorker(t, reply) {
  const previous = globalThis.chrome;
  globalThis.chrome = { runtime: {
    id: "test-extension",
    sendMessage(_message, respond) { queueMicrotask(() => respond(reply)); },
  } };
  t.after(() => {
    if (previous === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous;
  });
}

test("a successful legacy analytics reply is rejected before it reaches the progress reader", async (t) => {
  replyFromWorker(t, { ok: true, data: { numLegsPlayed: 100, headToHead: [] } });
  await assert.rejects(requestStats("analytics", {}), {
    code: EXTENSION_RELOAD_REQUIRED,
    message: /Reload The Oche/,
  });
});

test("a current worker's access error still reports the upstream cause", async (t) => {
  replyFromWorker(t, {
    protocol: STATS_PROTOCOL_VERSION, ok: false, code: "ACCESS_DENIED",
    error: "Autodarts denied access to these statistics (HTTP 403).",
  });
  await assert.rejects(requestStats("analytics", {}), {
    code: "ACCESS_DENIED",
    message: /HTTP 403/,
  });
});
