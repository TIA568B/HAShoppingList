// Per-item tick / undo state machine — complete-on-tap + reversing undo (finding H-1,
// docs/plans/08 & 11). Pure of the DOM: I/O (service calls), timers, and change
// notifications are injected so this is unit-testable without a browser.
//
// The view changes on tap; the network catches up behind it.
//
// Model:
//   Unchecked --tap--> COMPLETING (shown ticked) --success--> UNDO_WINDOW --expire--> (source)
//                                                --fail(retries)--> Unchecked (revert + error)
//   COMPLETING/UNDO_WINDOW --undo--> REVERSING (shown unticked) --success--> REVERTED --> (source)
//                                                --fail(retries)--> UNDO_WINDOW (still completed)
//   Calls for one uid never overlap: a newer tap/undo stops the older one's retries, waits for
//   its current attempt, then sends.
//   Source-wins reconcile cancels a local undo affordance if the source changed the uid.

export const ItemState = Object.freeze({
  UNCHECKED: "unchecked",
  COMPLETING: "completing",
  UNDO_WINDOW: "undo_window",
  REVERSING: "reversing",
  REVERTED: "reverted",
});

const DEFAULT_RETRIES = 5;

// Per-attempt timeout for a source service call. On poor reception a request can otherwise
// stall for a long time (the browser's own timeout can be tens of seconds), leaving the
// item stuck in COMPLETING with no feedback. Failing an attempt fast lets the retry/backoff
// loop take over quickly, so the tick feels responsive even when the network is flaky.
const DEFAULT_ATTEMPT_TIMEOUT_MS = 8000;

// Wrap a promise with a timeout. Rejects with a timeout error if `promise` has not settled
// within `ms`. The underlying HA call may still complete server-side; that is fine — the
// backend owns the end state (complete-on-tap) and the next inbound refresh reconciles.
function withTimeout(promise, ms, timer, clearFn) {
  if (!ms || ms <= 0) return promise;
  return new Promise((resolve, reject) => {
    const handle = timer(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearFn(handle);
        resolve(v);
      },
      (err) => {
        clearFn(handle);
        reject(err);
      },
    );
  });
}

// How long a finished undo keeps showing as unticked while the sensor catches up.
const REVERT_SETTLE_MS = 5000;

export class TickController {
  /**
   * @param {object} deps
   * @param {(uid:string, status:string)=>Promise<void>} deps.updateItem  send todo.update_item
   * @param {(item:{name:string,action:string})=>void} deps.onError       surface an error
   * @param {()=>void} deps.onChange                                       request a re-render
   * @param {(fn:()=>void, ms:number)=>any} [deps.setTimer]                timer factory (test seam)
   * @param {(handle:any)=>void} [deps.clearTimer]
   * @param {(ms:number)=>Promise<void>} [deps.sleep]                      backoff sleep (test seam)
   * @param {number} [deps.retries]
   * @param {number} [deps.attemptTimeoutMs]  give up on one attempt after this long
   */
  constructor(deps) {
    this._updateItem = deps.updateItem;
    this._onError = deps.onError || (() => {});
    this._onChange = deps.onChange || (() => {});
    this._setTimer = deps.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this._clearTimer = deps.clearTimer || ((h) => clearTimeout(h));
    this._sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this._retries = deps.retries ?? DEFAULT_RETRIES;
    this._attemptTimeoutMs = deps.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
    /** @type {Map<string, {state:string, name:string, grace:number, timer:any,
     *   confirmed:boolean, op:Promise<string>|null}>} */
    this._items = new Map();
    /** @type {Map<string, boolean>} last checked state per uid reported by the source */
    this._source = new Map();
  }

  /** Return the tracked local state for a uid, or null. */
  getState(uid) {
    const entry = this._items.get(uid);
    return entry ? entry.state : null;
  }

  /** True while the undo affordance should be shown for this uid. */
  isUndoable(uid) {
    const s = this.getState(uid);
    return s === ItemState.COMPLETING || s === ItemState.UNDO_WINDOW;
  }

  /** Checked state to display: local intent if tracked, else what the source says. */
  viewChecked(uid, sourceChecked) {
    const s = this.getState(uid);
    if (s === ItemState.COMPLETING || s === ItemState.UNDO_WINDOW) return true;
    if (s === ItemState.REVERSING || s === ItemState.REVERTED) return false;
    return sourceChecked;
  }

  /**
   * User taps an unchecked item. Shows it ticked and sends completion immediately; on success
   * starts the per-item undo window. On exhausted failure reverts and surfaces an error.
   */
  async tap(uid, name, gracePeriodSeconds) {
    const entry = this._begin(uid, ItemState.COMPLETING, name, gracePeriodSeconds);
    const result = await this._run(uid, entry, "completed", "complete");
    if (this._items.get(uid) !== entry) return; // superseded, or the card was torn down
    if (result === "ok") this._startUndoWindow(uid, entry);
    else this._clear(uid);
  }

  /** User taps undo, possibly before the completion has synced. Reverses via needs_action. */
  async undo(uid, name) {
    const previous = this._items.get(uid);
    const entry = this._begin(uid, ItemState.REVERSING, name ?? previous?.name, previous?.grace);
    const result = await this._run(uid, entry, "needs_action", "undo");
    if (this._items.get(uid) !== entry) return;
    if (result === "ok") {
      // The sensor may still report the old completion for a moment; hold the unticked view.
      entry.state = ItemState.REVERTED;
      entry.timer = this._setTimer(() => {
        if (this._items.get(uid) === entry) this._clear(uid);
      }, REVERT_SETTLE_MS);
      this._onChange();
    } else if (this._source.get(uid) === false) {
      this._clear(uid); // the completion never landed either
    } else {
      this._startUndoWindow(uid, entry); // still completed: let the user try again
    }
  }

  /**
   * Reconcile local state against an inbound projection. Source wins: if a tracked uid
   * is gone from the source, or its checked state was changed on Alexa directly, drop the
   * local undo affordance and adopt source state (finding M-7).
   * @param {Set<string>} sourceUids       uids present in the inbound projection
   * @param {Map<string,boolean>} checkedByUid  uid -> checked (from source)
   */
  reconcile(sourceUids, checkedByUid) {
    this._source = checkedByUid;
    for (const [uid, entry] of [...this._items.entries()]) {
      const sourceChecked = checkedByUid.get(uid);
      if (entry.state === ItemState.COMPLETING && sourceChecked) entry.confirmed = true;
      // In-flight calls resolve on their own; REVERTED expires on its own timer.
      if (entry.state !== ItemState.UNDO_WINDOW) continue;
      if (!sourceUids.has(uid)) {
        this._clear(uid); // removed on Alexa directly
      } else if (sourceChecked) {
        entry.confirmed = true;
      } else if (entry.confirmed) {
        // The source had caught up with our completion and has since gone back to unchecked:
        // reversed elsewhere. Before it catches up, "unchecked" is just stale and is ignored.
        this._clear(uid);
      }
    }
  }

  /** Cancel all pending timers (card teardown). Calls in flight carry on, so no tick is lost. */
  dispose() {
    for (const entry of this._items.values()) {
      if (entry.timer) this._clearTimer(entry.timer);
    }
    this._items.clear();
  }

  // --- internals --------------------------------------------------------

  /** Replace whatever is tracked for uid with a new intent and show it straight away. */
  _begin(uid, state, name, grace) {
    const previous = this._items.get(uid);
    if (previous && previous.timer) this._clearTimer(previous.timer);
    const entry = { state, name, grace, timer: null, confirmed: false, op: null };
    entry.after = previous ? previous.op : null;
    this._items.set(uid, entry);
    this._onChange();
    return entry;
  }

  /** Send the entry's call once any older call for the same uid has settled. */
  async _run(uid, entry, status, action) {
    entry.op = (async () => {
      if (entry.after) await entry.after;
      entry.after = null;
      return this._sendWithRetry(uid, entry, status, action);
    })();
    const result = await entry.op;
    entry.op = null;
    return result;
  }

  _isSuperseded(uid, entry) {
    const current = this._items.get(uid);
    return current !== undefined && current !== entry;
  }

  _startUndoWindow(uid, entry) {
    const ms = Math.max(1, Number(entry.grace) || 30) * 1000;
    entry.state = ItemState.UNDO_WINDOW;
    entry.confirmed = entry.confirmed || this._source.get(uid) === true;
    entry.timer = this._setTimer(() => {
      // Window expired: completion stands (no extra call); fall back to the source state.
      if (this._items.get(uid) === entry) this._clear(uid);
    }, ms);
    this._onChange();
  }

  /** @returns {Promise<"ok"|"failed"|"superseded">} */
  async _sendWithRetry(uid, entry, status, action) {
    const wanted = status === "completed";
    const before = this._source.get(uid);
    let delay = 500;
    const maxDelay = 5000; // cap backoff so a long retry chain stays responsive
    for (let attempt = 1; attempt <= this._retries; attempt++) {
      if (this._isSuperseded(uid, entry)) return "superseded";
      try {
        await withTimeout(
          Promise.resolve(this._updateItem(uid, status)),
          this._attemptTimeoutMs,
          this._setTimer,
          this._clearTimer,
        );
        return "ok";
      } catch (err) {
        if (this._isSuperseded(uid, entry)) return "superseded";
        // Only the reply was lost: the source has since changed to what we asked for.
        if (before === !wanted && this._source.get(uid) === wanted) return "ok";
        if (attempt >= this._retries) {
          this._onError({ name: entry.name, action, error: String(err) });
          return "failed";
        }
        await this._sleep(delay);
        delay = Math.min(delay * 3, maxDelay);
      }
    }
    return "failed";
  }

  _clear(uid) {
    const entry = this._items.get(uid);
    if (entry && entry.timer) this._clearTimer(entry.timer);
    this._items.delete(uid);
    this._onChange();
  }
}
