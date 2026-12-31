import assert from "node:assert/strict";
import { test } from "node:test";

import { ItemState, TickController } from "../src/tick-controller.js";

// A controllable timer/sleep harness so tests are deterministic.
function harness(opts = {}) {
  const timers = [];
  const calls = [];
  const errors = [];
  let changes = 0;
  const controller = new TickController({
    updateItem: async (uid, status) => {
      calls.push({ uid, status });
      if (opts.failUpdate) throw new Error("boom");
    },
    onError: (e) => errors.push(e),
    onChange: () => {
      changes += 1;
    },
    setTimer: (fn) => {
      const handle = { fn, cancelled: false };
      timers.push(handle);
      return handle;
    },
    clearTimer: (h) => {
      if (h) h.cancelled = true;
    },
    sleep: async () => {},
    retries: opts.retries ?? 3,
  });
  return {
    controller,
    calls,
    errors,
    fireTimers: () => timers.filter((t) => !t.cancelled).forEach((t) => t.fn()),
    get changes() {
      return changes;
    },
  };
}

test("tap sends completion immediately and enters undo window", async () => {
  const h = harness();
  await h.controller.tap("u1", "oat milk", 9);
  assert.deepEqual(h.calls, [{ uid: "u1", status: "completed" }]);
  assert.equal(h.controller.getState("u1"), ItemState.UNDO_WINDOW);
  assert.equal(h.controller.isUndoable("u1"), true);
});

test("undo within window sends reversing needs_action and clears", async () => {
  const h = harness();
  await h.controller.tap("u1", "oat milk", 9);
  await h.controller.undo("u1", "oat milk");
  assert.deepEqual(h.calls, [
    { uid: "u1", status: "completed" },
    { uid: "u1", status: "needs_action" },
  ]);
  // Held unticked while the sensor still reports the old completion, then released.
  assert.equal(h.controller.viewChecked("u1", true), false);
  h.fireTimers();
  assert.equal(h.controller.getState("u1"), null);
});

test("window expiry drops the affordance with no extra call", async () => {
  const h = harness();
  await h.controller.tap("u1", "oat milk", 9);
  h.fireTimers();
  assert.equal(h.controller.getState("u1"), null);
  assert.equal(h.controller.isUndoable("u1"), false);
  assert.equal(h.calls.length, 1); // no extra call on expiry
});

test("independent per-item undo windows", async () => {
  const h = harness();
  await h.controller.tap("u1", "milk", 9);
  await h.controller.tap("u2", "bread", 9);
  await h.controller.undo("u1", "milk");
  assert.equal(h.controller.getState("u1"), ItemState.REVERTED);
  assert.equal(h.controller.getState("u2"), ItemState.UNDO_WINDOW);
});

test("failed completion after retries reverts and surfaces an error (Req 5.4)", async () => {
  const h = harness({ failUpdate: true });
  await h.controller.tap("u1", "oat milk", 9);
  assert.equal(h.controller.getState("u1"), null); // reverted
  assert.equal(h.errors.length, 1);
  assert.equal(h.errors[0].action, "complete");
});

test("card gone during undo window: completion already synced, nothing dropped", async () => {
  const h = harness();
  await h.controller.tap("u1", "oat milk", 9);
  // Simulate teardown before expiry.
  h.controller.dispose();
  // The completion call was already sent on tap.
  assert.deepEqual(h.calls, [{ uid: "u1", status: "completed" }]);
});

test("inbound delete during undo window cancels the affordance (source wins)", async () => {
  const h = harness();
  await h.controller.tap("u1", "oat milk", 9);
  assert.equal(h.controller.isUndoable("u1"), true);
  // Source no longer has u1 (deleted on Alexa directly).
  h.controller.reconcile(new Set(), new Map());
  assert.equal(h.controller.getState("u1"), null);
});

test("inbound uncheck during undo window adopts source state", async () => {
  const h = harness();
  await h.controller.tap("u1", "oat milk", 9);
  // Source catches up with the completion, then shows it unchecked (reversed elsewhere).
  h.controller.reconcile(new Set(["u1"]), new Map([["u1", true]]));
  h.controller.reconcile(new Set(["u1"]), new Map([["u1", false]]));
  assert.equal(h.controller.getState("u1"), null);
});

test("failed undo leaves item completed (safe direction)", async () => {
  const h = harness();
  await h.controller.tap("u1", "oat milk", 9);
  // Now make updates fail for the undo call.
  h.controller._updateItem = async () => {
    throw new Error("boom");
  };
  await h.controller.undo("u1", "oat milk");
  assert.equal(h.controller.viewChecked("u1", true), true);
  assert.equal(h.controller.isUndoable("u1"), true); // can be tried again
});

// --- instant feedback and weak signal -------------------------------------

// Update calls that stay pending until the test settles them.
function pendingHarness(opts = {}) {
  const calls = [];
  const errors = [];
  const timers = [];
  const controller = new TickController({
    updateItem: (uid, status) =>
      new Promise((resolve, reject) => calls.push({ uid, status, resolve, reject })),
    onError: (e) => errors.push(e),
    setTimer: (fn, ms) => {
      const handle = { fn, ms, cancelled: false };
      timers.push(handle);
      return handle;
    },
    clearTimer: (h) => {
      if (h) h.cancelled = true;
    },
    sleep: async () => {},
    ...opts,
  });
  return { controller, calls, errors, timers };
}
const settle = () => new Promise((r) => setImmediate(r));

test("item shows ticked and undoable before the call returns", () => {
  const h = pendingHarness();
  h.controller.tap("u1", "milk", 9);
  assert.equal(h.calls.length, 1);
  assert.equal(h.controller.viewChecked("u1", false), true);
  assert.equal(h.controller.isUndoable("u1"), true);
});

test("undo before the tick has synced waits its turn, then reverses", async () => {
  const h = pendingHarness();
  h.controller.tap("u1", "milk", 9);
  h.controller.undo("u1", "milk");
  assert.equal(h.controller.viewChecked("u1", false), false); // instant
  await settle();
  assert.equal(h.calls.length, 1); // not overlapping the completion
  h.calls[0].resolve();
  await settle();
  assert.deepEqual(h.calls.map((c) => c.status), ["completed", "needs_action"]);
});

test("undo stops the retries of a failing tick", async () => {
  const h = pendingHarness();
  h.controller.tap("u1", "milk", 9);
  h.controller.undo("u1", "milk");
  h.calls[0].reject(new Error("offline"));
  await settle();
  assert.deepEqual(h.calls.map((c) => c.status), ["completed", "needs_action"]);
  assert.equal(h.errors.length, 0);
});

test("rapid tick, undo, tick ends ticked", async () => {
  const h = pendingHarness();
  h.controller.tap("u1", "milk", 9);
  h.controller.undo("u1", "milk");
  h.controller.tap("u1", "milk", 9);
  h.calls[0].resolve();
  await settle();
  // The undo was superseded before it was sent, so only completions go out.
  assert.deepEqual(h.calls.map((c) => c.status), ["completed", "completed"]);
  h.calls[1].resolve();
  await settle();
  assert.equal(h.controller.getState("u1"), ItemState.UNDO_WINDOW);
});

test("a stale sensor update after a synced tick does not untick it", async () => {
  const h = harness();
  await h.controller.tap("u1", "milk", 9);
  h.controller.reconcile(new Set(["u1"]), new Map([["u1", false]]));
  assert.equal(h.controller.viewChecked("u1", false), true);
  assert.equal(h.controller.isUndoable("u1"), true);
});

test("a stalled attempt times out and is retried", async () => {
  const h = pendingHarness({ attemptTimeoutMs: 8000 });
  h.controller.tap("u1", "milk", 9);
  const timeout = h.timers.find((t) => t.ms === 8000);
  assert.ok(timeout);
  timeout.fn();
  await settle();
  assert.equal(h.calls.length, 2);
  assert.equal(h.controller.viewChecked("u1", false), true); // still ticked meanwhile
});

test("a lost reply is not retried once the source shows the tick", async () => {
  const h = pendingHarness();
  h.controller.reconcile(new Set(["u1"]), new Map([["u1", false]]));
  h.controller.tap("u1", "milk", 9);
  h.controller.reconcile(new Set(["u1"]), new Map([["u1", true]]));
  h.calls[0].reject(new Error("timed out"));
  await settle();
  assert.equal(h.calls.length, 1);
  assert.equal(h.controller.getState("u1"), ItemState.UNDO_WINDOW);
});

test("closing the card does not stop a failing tick from being retried", async () => {
  const h = pendingHarness();
  h.controller.tap("u1", "milk", 9);
  h.controller.dispose();
  h.calls[0].reject(new Error("offline"));
  await settle();
  assert.equal(h.calls.length, 2);
  h.calls[1].resolve();
  await settle();
  assert.equal(h.controller.getState("u1"), null);
});
