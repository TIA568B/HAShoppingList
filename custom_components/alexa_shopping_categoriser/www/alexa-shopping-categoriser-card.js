// Text normalisation mirroring the backend categoriser (docs/plans/07).
// Used only for add-reconciliation (matching an optimistic placeholder to the inbound
// item by normalized summary). Kept deliberately simple and dependency-free.

const QTY_RE = /^\s*(?:a\s+)?\d+\s*(?:[a-z]+)?\b/i;
const STRIP_PUNCT_RE = /[^\w\s'-]/gu;
const WHITESPACE_RE = /\s+/g;

const UNIT_WORDS = new Set([
  "x", "g", "kg", "mg", "ml", "l", "litre", "litres", "liter", "liters",
  "pack", "packs", "dozen", "bunch", "tin", "tins", "can", "cans",
  "bottle", "bottles", "box", "boxes", "bag", "bags",
]);

function stripLeadingUnitWord(text) {
  // Handle a leading "a <unit>" like "a dozen eggs" -> "eggs".
  const parts = text.split(/\s+/);
  if (parts.length > 1 && parts[0] === "a" && UNIT_WORDS.has(parts[1])) {
    return parts.slice(2).join(" ").trim();
  }
  return text;
}

function stripLeadingQuantity(text) {
  const match = text.match(QTY_RE);
  if (!match) {
    return stripLeadingUnitWord(text);
  }
  const remainder = text.slice(match[0].length).trim();
  if (!remainder) return text;
  const parts = remainder.split(/\s+/);
  if (parts.length > 1 && UNIT_WORDS.has(parts[0])) {
    return parts.slice(1).join(" ").trim();
  }
  return remainder;
}

function normalize(text) {
  if (text == null) return "";
  const lowered = String(text).trim().toLowerCase();
  const stripped = stripLeadingQuantity(lowered);
  const cleaned = stripped.replace(STRIP_PUNCT_RE, " ");
  return cleaned.replace(WHITESPACE_RE, " ").trim();
}

// Add reconciliation (finding REVIEW2-002, docs/plans/08 & 11).
// todo.add_item does not return the created uid, so an optimistically-added item carries
// a client token with no uid. On the next inbound refresh we adopt the first inbound
// needs_action item whose normalized summary matches, taking over its real uid. Unmatched
// placeholders are dropped after a bounded window.


class AddReconciler {
  /**
   * @param {object} [opts]
   * @param {number} [opts.windowMs]  how long to keep an unmatched placeholder (default 30s)
   * @param {()=>number} [opts.now]   clock (test seam)
   */
  constructor(opts = {}) {
    this._windowMs = opts.windowMs ?? 30000;
    this._now = opts.now ?? (() => Date.now());
    /** @type {Map<string,{normalized:string, createdAt:number}>} placeholders by client token */
    this._pending = new Map();
  }

  /** Register an optimistic add; returns a client token used to track it. */
  register(text) {
    const token = `pending-${this._now()}-${Math.random().toString(36).slice(2)}`;
    this._pending.set(token, { normalized: normalize(text), createdAt: this._now() });
    return token;
  }

  get pendingCount() {
    return this._pending.size;
  }

  hasPending(token) {
    return this._pending.has(token);
  }

  /**
   * Given the inbound needs_action items, resolve placeholders.
   * @param {Array<{uid:string, name:string, checked:boolean}>} inboundItems
   * @returns {Array<{token:string, uid:string}>} adopted (token -> real uid) mappings
   */
  reconcile(inboundItems) {
    const adopted = [];
    const now = this._now();
    const availableByNorm = new Map();
    for (const item of inboundItems) {
      if (item.checked) continue;
      const norm = normalize(item.name);
      if (!availableByNorm.has(norm)) availableByNorm.set(norm, []);
      availableByNorm.get(norm).push(item.uid);
    }

    for (const [token, placeholder] of [...this._pending.entries()]) {
      const candidates = availableByNorm.get(placeholder.normalized);
      if (candidates && candidates.length) {
        const uid = candidates.shift();
        adopted.push({ token, uid });
        this._pending.delete(token);
        continue;
      }
      // Drop stale placeholders past the window.
      if (now - placeholder.createdAt > this._windowMs) {
        this._pending.delete(token);
      }
    }
    return adopted;
  }
}

// The always-present default shop bucket for items with no assigned store. When focusing a
// shop we keep this expanded too, since unassigned items can be picked up at any store.
const NO_PREFERENCE = "No Preference";

// Card-local manual collapse state, independent per shop and per category (Req 7.7).
// Never written back to the sensor. Composes with the server auto-collapse hint:
// - manual override (if the user has explicitly toggled) wins;
// - otherwise fall back to the server `collapsed` auto-collapse-when-empty hint.

class CollapseState {
  constructor() {
    this._shops = new Map(); // shopName -> bool (manual collapsed)
    this._cats = new Map(); // `${shopName}\u0000${catName}` -> bool
  }

  _catKey(shop, cat) {
    return `${shop}\u0000${cat}`;
  }

  toggleShop(shop, autoHint = false) {
    const current = this._shops.has(shop) ? this._shops.get(shop) : autoHint;
    this._shops.set(shop, !current);
  }

  toggleCategory(shop, cat, autoHint = false) {
    const key = this._catKey(shop, cat);
    const current = this._cats.has(key) ? this._cats.get(key) : autoHint;
    this._cats.set(key, !current);
  }

  // Effective collapsed state: manual override if set, else the server auto hint.
  isShopCollapsed(shop, autoHint) {
    return this._shops.has(shop) ? this._shops.get(shop) : autoHint;
  }

  isCategoryCollapsed(shop, cat, autoHint) {
    const key = this._catKey(shop, cat);
    return this._cats.has(key) ? this._cats.get(key) : autoHint;
  }

  // Collapse every shop except the focused one — but always keep "No Preference" expanded
  // too, since unassigned items can be bought at any store you're focusing on.
  focusShop(focusShop, allShopNames) {
    for (const name of allShopNames) {
      const keepOpen = name === focusShop || name === NO_PREFERENCE;
      this._shops.set(name, !keepOpen);
    }
  }

  // True when `focusShop` is currently focused: it is expanded and every other shop is
  // collapsed, ignoring "No Preference" (which focus deliberately leaves open). `autoHints`
  // maps shopName -> server hint so shops the user hasn't manually toggled are judged by
  // their effective state.
  isShopFocused(focusShop, allShopNames, autoHints = {}) {
    let sawFocus = false;
    for (const name of allShopNames) {
      const collapsed = this.isShopCollapsed(name, !!autoHints[name]);
      if (name === focusShop) {
        if (collapsed) return false; // the focused shop must itself be expanded
        sawFocus = true;
      } else if (name === NO_PREFERENCE) {
        continue; // focus leaves No Preference open, so its state never breaks focus
      } else if (!collapsed) {
        return false; // some other real shop is still expanded => not focused
      }
    }
    return sawFocus;
  }

  // Expand every shop ("show all") — clears a previous focus.
  expandAll(allShopNames) {
    for (const name of allShopNames) {
      this._shops.set(name, false);
    }
  }
}

// Safe text helpers. The card NEVER injects raw user text as HTML; it uses
// textContent for DOM writes. escapeHtml is provided only for the rare case of building
// a string that will be assigned to a trusted template, and is defensive by default.


// Set text content safely on an element (preferred over innerHTML for user text).
function setText(el, value) {
  el.textContent = value == null ? "" : String(value);
}

// Prevent keystrokes typed into a form field from bubbling out of the card and triggering
// Home Assistant's global keyboard shortcuts (e.g. "c" quick-bar, "e", "a"). HA registers a
// shortcut listener on `window` (tinykeys, via ShortcutManager); without this, typing a
// category/shop/item name fires those shortcuts and the field is unusable.
//
// We register in the CAPTURE phase (as well as bubble) and use stopImmediatePropagation so
// the event never reaches HA's window-level listener regardless of which phase HA listens in.
// A plain bubble-phase stopPropagation is not enough if HA ever listens in the capture phase
// (the event would reach window before our handler ran). We deliberately do NOT call
// preventDefault, so the keystroke still lands in the input as normal text.
//
// Any key handler the field itself needs (e.g. Enter to submit) must be registered BEFORE
// calling this, in the capture phase, or it is swallowed too.
function stopKeyboardPropagation(el) {
  const swallow = (e) => e.stopImmediatePropagation();
  for (const type of ["keydown", "keyup", "keypress"]) {
    el.addEventListener(type, swallow, { capture: true });
    el.addEventListener(type, swallow);
  }
}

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

const ItemState = Object.freeze({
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

class TickController {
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

// Alexa Shopping List Categoriser — custom Lovelace card.
// Renders the shop-primary, category-secondary projection from the categorised sensor and
// drives tick/undo/add/shop interactions. All user text is written via textContent (never
// innerHTML), and only documented HA services/websocket APIs are used.


const SUPPORTED_ATTRIBUTES_VERSION = 3;
const INTEGRATION_DOMAIN = "alexa_shopping_categoriser";

// Card build version, shown in a small footer so a deployed/cached-stale card is obvious
// at a glance (deploy verification). It is NOT hard-coded: the integration serves this
// module cache-busted with `?v=<manifest version>` (see frontend.py), so we read that same
// query off our own module URL. This guarantees the footer always reflects the version HA
// actually served. If the module was somehow loaded without the query (e.g. hand-added to a
// dashboard with a bare path), CARD_VERSION is null and the footer is omitted rather than
// showing a misleading fixed number.
function versionFromUrl(moduleUrl) {
  try {
    return new URL(moduleUrl).searchParams.get("v");
  } catch (_err) {
    return null;
  }
}

const CARD_VERSION = versionFromUrl(import.meta.url);

class AlexaShoppingCategoriserCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._config = null;
    this._hass = null;
    this._collapse = new CollapseState();
    this._adds = new AddReconciler();
    this._errors = [];
    this._reviewBannerDismissed = false;
    this._editingUid = null; // uid whose per-item edit menu is open (card-local)
    this._tick = new TickController({
      updateItem: (uid, status) => this._updateItem(uid, status),
      onError: (e) => this._pushError(e),
      onChange: () => this._render(),
    });
    this._built = false;
  }

  setConfig(config) {
    if (!config || !config.entity) {
      throw new Error("alexa-shopping-categoriser-card: 'entity' is required");
    }
    this._config = {
      entity: config.entity,
      source_entity: config.source_entity || null,
      no_preference_position: config.no_preference_position === "first" ? "first" : "last",
    };
    this._render();
  }

  set hass(hass) {
    const previous = this._hass && this._hass.states[this._config.entity];
    this._hass = hass;
    const state = hass && hass.states[this._config.entity];
    // HA assigns `hass` on every state change of ANY entity. State objects are immutable, so
    // an identical reference means our sensor did not change: skip the rebuild. Rebuilding
    // here would replace a checkbox mid-press and swallow the tap.
    if (state && state === previous) return;
    if (state) {
      const uids = new Set();
      const checkedByUid = new Map();
      const inbound = [];
      for (const shop of state.attributes.shop_groups || []) {
        for (const cat of shop.categories || []) {
          for (const item of cat.items || []) {
            uids.add(item.uid);
            checkedByUid.set(item.uid, !!item.checked);
            inbound.push(item);
          }
        }
      }
      this._tick.reconcile(uids, checkedByUid);
      this._adds.reconcile(inbound);
    }
    this._render();
  }

  getCardSize() {
    return 6;
  }

  // --- HA I/O (sanctioned calls only) -----------------------------------

  _sourceEntity(state) {
    return (
      this._config.source_entity ||
      (state && state.attributes && state.attributes.source_entity_id) ||
      null
    );
  }

  async _updateItem(uid, status) {
    const state = this._hass.states[this._config.entity];
    const source = this._sourceEntity(state);
    await this._hass.callService("todo", "update_item", {
      item: uid,
      status,
      entity_id: source,
    });
  }

  async _addItem(text) {
    const state = this._hass.states[this._config.entity];
    const source = this._sourceEntity(state);
    const token = this._adds.register(text);
    try {
      await this._hass.callService("todo", "add_item", { item: text, entity_id: source });
    } catch (err) {
      this._pushError({ name: text, action: "add", error: String(err) });
    }
    return token;
  }

  async _assignShop(itemText, shop) {
    await this._hass.callService(INTEGRATION_DOMAIN, "assign_shop", {
      item_text: itemText,
      shop,
    });
  }

  async _recategorise(itemText, category) {
    await this._hass.callService(INTEGRATION_DOMAIN, "recategorise_item", {
      item_text: itemText,
      category,
    });
  }

  // Generic integration-service caller used by the settings panels. Surfaces a
  // dismissible error (naming the action) on failure and never throws to the caller.
  async _callIntegration(service, data, actionLabel) {
    try {
      await this._hass.callService(INTEGRATION_DOMAIN, service, data);
      return true;
    } catch (err) {
      this._pushRawError(`Couldn't ${actionLabel}: ${this._serviceErrorMessage(err)}`);
      return false;
    }
  }

  _serviceErrorMessage(err) {
    // HA wraps ServiceValidationError; surface its message if present, else a generic hint.
    const msg = err && (err.message || err.error || (err.body && err.body.message));
    return typeof msg === "string" && msg.trim() ? msg : "please check the value and try again";
  }

  _pushError(e) {
    const label =
      e.action === "complete" ? "complete" : e.action === "undo" ? "undo" : e.action;
    this._pushRawError(`Failed to ${label} "${e.name}". Please try again.`);
  }

  _pushRawError(message) {
    this._errors.push(message);
    this._render();
  }

  // --- rendering (safe DOM; no innerHTML with user text) ----------------

  _render() {
    if (!this._config) return;
    const root = this.shadowRoot;
    if (!this._built) {
      root.innerHTML = "";
      const style = document.createElement("style");
      style.textContent = CARD_CSS;
      root.appendChild(style);
      this._container = document.createElement("ha-card");
      root.appendChild(this._container);
      this._built = true;
    }
    const container = this._container;
    // Preserve the add-item field across the full rebuild. Every sensor update re-renders by
    // replacing all children, which would otherwise destroy the focused <input>, drop what the user typed, and (on mobile) dismiss the keyboard.
    // Capture value + focus + caret here and restore them after the add row is rebuilt.
    this._addFocus = null;
    if (this._addInput) {
      const active = this.shadowRoot.activeElement === this._addInput;
      this._addFocus = {
        value: this._addInput.value,
        focused: active,
        start: active ? this._addInput.selectionStart : null,
        end: active ? this._addInput.selectionEnd : null,
      };
    }
    // The current input node is about to be detached; drop the reference so an early-return
    // render path (unavailable/empty) can't later read a stale, detached element.
    this._addInput = null;

    // Clear children (rebuild body). Style node persists on the shadow root.
    container.replaceChildren();

    const state = this._hass && this._hass.states[this._config.entity];
    if (!state) {
      container.appendChild(this._msg("Sensor not found. Check the card 'entity'."));
      return;
    }
    if (state.state === "unavailable" || state.state === "unknown") {
      container.appendChild(this._msg("Shopping list is currently unavailable."));
      return;
    }

    const attrs = state.attributes || {};
    this._attrs = attrs; // cached for per-item edit menu (shop/category options)
    const version = attrs.attributes_version;
    if (typeof version === "number" && version > SUPPORTED_ATTRIBUTES_VERSION) {
      container.appendChild(
        this._msg("This card is out of date for the shopping list data. Please update the card."),
      );
      // Continue rendering what we understand rather than crashing.
    }

    this._renderErrors(container);
    this._renderReviewBanner(container, attrs);
    this._renderAddRow(container);

    const grace = (attrs.options && attrs.options.grace_period_seconds) || 30;
    let groups = [...(attrs.shop_groups || [])];
    if (this._config.no_preference_position === "first") {
      groups = groups.sort((a, b) =>
        a.name === "No Preference" ? -1 : b.name === "No Preference" ? 1 : 0,
      );
    }
    const allShopNames = groups.map((g) => g.name);
    // Auto-collapse hints per shop, so Focus's toggle can judge effective state for shops the
    // user hasn't manually toggled.
    const shopAutoHints = {};
    for (const g of groups) shopAutoHints[g.name] = this._shopAutoHint(g);

    let renderedShops = 0;
    for (const shop of groups) {
      const el = this._renderShop(shop, grace, allShopNames, shopAutoHints);
      if (el !== null) {
        container.appendChild(el);
        renderedShops += 1;
      }
    }

    if (renderedShops === 0) {
      container.appendChild(this._msg("Your shopping list is empty."));
    }

    if (CARD_VERSION) {
      const footer = document.createElement("div");
      footer.className = "asc-version";
      setText(footer, `v${CARD_VERSION}`);
      container.appendChild(footer);
    }
  }

  _msg(text) {
    const div = document.createElement("div");
    div.className = "asc-msg";
    setText(div, text);
    return div;
  }

  _renderErrors(container) {
    for (const err of this._errors) {
      const bar = document.createElement("div");
      bar.className = "asc-error";
      bar.setAttribute("role", "alert");
      const span = document.createElement("span");
      setText(span, err);
      const btn = document.createElement("button");
      setText(btn, "Dismiss");
      btn.setAttribute("aria-label", "Dismiss error");
      btn.addEventListener("click", () => {
        this._errors = this._errors.filter((e) => e !== err);
        this._render();
      });
      bar.append(span, btn);
      container.appendChild(bar);
    }
  }

  _renderReviewBanner(container, attrs) {
    if (this._reviewBannerDismissed) return;
    // First-setup intent (Req 1.7): show once when there is an uncategorised backlog.
    if (!attrs.uncategorised_count) return;
    const bar = document.createElement("div");
    bar.className = "asc-review";
    const span = document.createElement("span");
    setText(
      span,
      `You have ${attrs.uncategorised_count} uncategorised item(s). Review your categories to tidy them.`,
    );
    const btn = document.createElement("button");
    setText(btn, "Dismiss");
    btn.addEventListener("click", () => {
      this._reviewBannerDismissed = true;
      this._render();
    });
    bar.append(span, btn);
    container.appendChild(bar);
  }

  _renderAddRow(container) {
    const row = document.createElement("div");
    row.className = "asc-add";
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = "Add an item…";
    input.setAttribute("aria-label", "Add an item");
    // Keep a live reference so _render can carry value/focus/caret across a rebuild.
    this._addInput = input;
    const add = document.createElement("button");
    setText(add, "Add");
    const submit = () => {
      const text = input.value.trim();
      if (!text) return;
      input.value = "";
      this._addItem(text);
    };
    add.addEventListener("click", submit);
    // Capture phase and registered first: stopKeyboardPropagation swallows everything after it.
    input.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Enter") submit();
      },
      { capture: true },
    );
    stopKeyboardPropagation(input);
    row.append(input, add);
    container.appendChild(row);

    // Restore what the user had typed and, if the field was focused before the rebuild,
    // re-focus it and restore the caret. This is what stops a background HA state update
    // from dismissing the mobile keyboard mid-typing.
    const saved = this._addFocus;
    if (saved) {
      input.value = saved.value;
      if (saved.focused) {
        input.focus();
        if (saved.start != null) {
          try {
            input.setSelectionRange(saved.start, saved.end);
          } catch {
            // setSelectionRange throws for some input types/states; caret restore is best-effort.
          }
        }
      }
    }
  }

  // Checked state to display: a tick or undo still syncing wins over the sensor.
  _isChecked(item) {
    return this._tick.viewChecked(item.uid, !!item.checked);
  }

  // Unticked items always show; ticked ones only while undoable, or with show_completed.
  _visibleItems(cat) {
    const showCompleted = (this._attrs?.options?.show_completed) ?? false;
    return (cat.items || []).filter(
      (i) => !this._isChecked(i) || showCompleted || this._tick.isUndoable(i.uid),
    );
  }

  // A category stays on screen while it has something left to buy or something to undo.
  _isCategoryActive(cat) {
    return (cat.items || []).some((i) => !this._isChecked(i) || this._tick.isUndoable(i.uid));
  }

  // The server's collapse-when-empty hints, ignored while a local tick or undo keeps the group
  // active (otherwise ticking the last item would hide its own Undo button).
  _shopAutoHint(shop) {
    return !!shop.collapsed && !(shop.categories || []).some((c) => this._isCategoryActive(c));
  }

  _categoryAutoHint(cat) {
    return !!cat.collapsed && !this._isCategoryActive(cat);
  }

  _renderShop(shop, grace, allShopNames, shopAutoHints = {}) {
    const categories = (shop.categories || []).filter((c) => this._isCategoryActive(c));
    // A shop with nothing left to buy or undo is not displayed at all.
    if (categories.length === 0) return null;

    const section = document.createElement("section");
    section.className = "asc-shop";

    const shopUnchecked = categories.reduce(
      (n, c) => n + (c.items || []).filter((i) => !this._isChecked(i)).length,
      0,
    );
    const autoHint = this._shopAutoHint(shop);
    const collapsed = this._collapse.isShopCollapsed(shop.name, autoHint);

    const header = document.createElement("button");
    header.className = "asc-shop-header";
    header.setAttribute("aria-expanded", String(!collapsed));
    setText(header, `${shop.name} (${shopUnchecked})`);
    header.addEventListener("click", () => {
      this._collapse.toggleShop(shop.name, autoHint);
      this._render();
    });
    section.appendChild(header);

    // Focus is a toggle: focus this shop (collapse the rest), and if it is already the only
    // expanded shop, tapping again expands everything ("Show all"). Without the toggle there
    // was no way to undo a focus from the button — the other shops stayed collapsed.
    const isFocused = this._collapse.isShopFocused(shop.name, allShopNames, shopAutoHints);
    const focus = document.createElement("button");
    focus.className = "asc-focus";
    setText(focus, isFocused ? "Show all" : "Focus");
    focus.setAttribute(
      "aria-label",
      isFocused ? "Show all shops" : `Focus ${shop.name}`,
    );
    focus.setAttribute("aria-pressed", String(isFocused));
    focus.addEventListener("click", (e) => {
      // Don't let the click also toggle the header's collapse.
      e.stopPropagation();
      if (isFocused) {
        this._collapse.expandAll(allShopNames);
      } else {
        this._collapse.focusShop(shop.name, allShopNames);
      }
      this._render();
    });
    header.appendChild(focus);

    if (collapsed) return section;

    for (const cat of categories) {
      section.appendChild(this._renderCategory(shop, cat, grace));
    }
    return section;
  }

  _renderCategory(shop, cat, grace) {
    const items = this._visibleItems(cat);
    const unchecked = items.filter((i) => !this._isChecked(i)).length;

    const wrap = document.createElement("div");
    wrap.className = "asc-cat";
    const autoHint = this._categoryAutoHint(cat);
    const collapsed = this._collapse.isCategoryCollapsed(shop.name, cat.name, autoHint);

    const header = document.createElement("button");
    header.className = "asc-cat-header";
    header.setAttribute("aria-expanded", String(!collapsed));
    setText(header, `${cat.name} (${unchecked})`);
    header.addEventListener("click", () => {
      this._collapse.toggleCategory(shop.name, cat.name, autoHint);
      this._render();
    });
    wrap.appendChild(header);

    if (collapsed) return wrap;

    const list = document.createElement("ul");
    list.className = "asc-items";
    for (const item of items) {
      list.appendChild(this._renderItem(item, grace));
    }
    wrap.appendChild(list);
    return wrap;
  }

  _renderItem(item, grace) {
    const li = document.createElement("li");
    li.className = "asc-item";

    const checked = this._isChecked(item);
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = checked;
    box.setAttribute("aria-label", item.name);
    box.addEventListener("change", () => {
      if (this._isChecked(item)) {
        this._tick.undo(item.uid, item.name);
      } else {
        this._tick.tap(item.uid, item.name, grace);
      }
    });

    const label = document.createElement("span");
    label.className = checked ? "asc-name checked" : "asc-name";
    setText(label, item.name);

    li.append(box, label);

    if (this._tick.isUndoable(item.uid)) {
      const undo = document.createElement("button");
      undo.className = "asc-undo";
      setText(undo, "Undo");
      undo.setAttribute("aria-label", `Undo ${item.name}`);
      undo.addEventListener("click", () => this._tick.undo(item.uid, item.name));
      li.appendChild(undo);
    }

    // Pencil: opens a card-local edit menu (set shop / set category). Buttons only — no
    // text inputs — so there is nothing that can leak keystrokes to HA hotkeys.
    const pencil = document.createElement("button");
    pencil.className = "asc-edit";
    setText(pencil, "\u270e"); // pencil glyph
    pencil.setAttribute("aria-label", `Edit ${item.name}`);
    pencil.setAttribute("title", "Set shop / category");
    pencil.addEventListener("click", () => {
      this._editingUid = this._editingUid === item.uid ? null : item.uid;
      this._render();
    });
    li.appendChild(pencil);

    if (this._editingUid === item.uid) {
      li.appendChild(this._renderEditMenu(item));
    }

    return li;
  }

  _renderEditMenu(item) {
    const attrs = this._attrs || {};
    const menu = document.createElement("div");
    menu.className = "asc-edit-menu";
    menu.setAttribute("role", "menu");

    // Options are sorted alphabetically (case-insensitive) so they are easy to scan; the
    // "No Preference" / "Uncategorised" defaults are pinned last, not sorted in.
    const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: "base" });
    const shopNames = [
      ...(attrs.shop_definitions || []).map((s) => s.name).sort(byName),
      "No Preference",
    ];
    const catNames = [
      ...(attrs.category_definitions || []).map((c) => c.name).sort(byName),
      "Uncategorised",
    ];

    menu.appendChild(
      this._optionGroup("Shop", shopNames, item.shop, (shop) =>
        this._setItemShop(item, shop),
      ),
    );
    menu.appendChild(
      this._optionGroup("Category", catNames, item.category, (category) =>
        this._setItemCategory(item, category),
      ),
    );
    return menu;
  }

  _optionGroup(title, names, current, onChoose) {
    const group = document.createElement("div");
    group.className = "asc-edit-group";
    const heading = document.createElement("div");
    heading.className = "asc-edit-heading";
    setText(heading, title);
    group.appendChild(heading);
    for (const name of names) {
      const btn = document.createElement("button");
      btn.className = name === current ? "asc-edit-opt current" : "asc-edit-opt";
      setText(btn, name);
      btn.setAttribute("role", "menuitemradio");
      btn.setAttribute("aria-checked", String(name === current));
      btn.addEventListener("click", () => onChoose(name));
      group.appendChild(btn);
    }
    return group;
  }

  async _setItemShop(item, shop) {
    this._editingUid = null;
    const ok = await this._callIntegration(
      "assign_shop",
      { item_text: item.name, shop, apply_to_uid: item.uid },
      `set shop for "${item.name}"`,
    );
    if (ok) this._render();
  }

  async _setItemCategory(item, category) {
    this._editingUid = null;
    const ok = await this._callIntegration(
      "recategorise_item",
      { item_text: item.name, category, apply_to_uid: item.uid },
      `set category for "${item.name}"`,
    );
    if (ok) this._render();
  }

  disconnectedCallback() {
    this._tick.dispose();
  }
}

const CARD_CSS = `
  ha-card { padding: 8px; display: block; }
  .asc-msg { padding: 8px; color: var(--secondary-text-color); }
  .asc-error { background: var(--error-color, #db4437); color: white; padding: 6px 8px;
    border-radius: 6px; margin-bottom: 6px; display: flex; justify-content: space-between; gap: 6px; align-items: center; }
  .asc-review { background: var(--primary-color, #03a9f4); color: white; padding: 6px 8px;
    border-radius: 6px; margin-bottom: 6px; display: flex; justify-content: space-between; gap: 6px; align-items: center; }
  .asc-error button, .asc-review button { padding: 4px 8px; border-radius: 4px; cursor: pointer; border: none; background: rgba(255,255,255,0.2); color: white; }
  .asc-add { display: flex; gap: 6px; margin-bottom: 8px; }
  .asc-add input { flex: 1; padding: 6px 8px; border-radius: 4px; border: 1px solid var(--divider-color, #e0e0e0); }
  .asc-add button { padding: 6px 12px; border-radius: 4px; cursor: pointer; background: var(--primary-color, #03a9f4); color: white; border: none; }
  .asc-shop { margin-bottom: 8px; }
  .asc-shop-header { width: 100%; text-align: left; font-weight: 600; font-size: 1em;
    background: none; border: none; cursor: pointer; padding: 4px 0; color: var(--primary-text-color);
    display: flex; justify-content: space-between; align-items: center; gap: 6px; }
  .asc-focus { font-size: 0.7em; font-weight: normal; padding: 2px 6px; border-radius: 3px; cursor: pointer; background: var(--primary-color, #03a9f4); color: white; border: none; }
  .asc-cat { margin-left: 6px; }
  .asc-cat-header { width: 100%; text-align: left; background: none; border: none; cursor: pointer;
    padding: 2px 0; font-size: 0.95em; color: var(--secondary-text-color); }
  .asc-items { list-style: none; margin: 0; padding: 0 0 0 4px; }
  .asc-item { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 2px 0; }
  .asc-item input[type="checkbox"] { width: 28px; height: 28px; flex: 0 0 auto; cursor: pointer; accent-color: var(--primary-color, #03a9f4); }
  .asc-name { font-size: 0.95em; line-height: 1.2; }
  .asc-name.checked { text-decoration: line-through; opacity: 0.55; }
  .asc-undo { margin-left: auto; padding: 2px 6px; font-size: 0.85em; border-radius: 3px; cursor: pointer; background: var(--primary-color, #03a9f4); color: white; border: none; }
  .asc-edit { margin-left: auto; background: none; border: none; cursor: pointer;
    font-size: 1em; line-height: 1; padding: 2px 4px; color: var(--secondary-text-color); }
  .asc-undo + .asc-edit { margin-left: 0; }
  .asc-edit-menu { flex-basis: 100%; display: flex; flex-wrap: wrap; gap: 12px;
    padding: 6px 4px; margin: 2px 0; background: var(--secondary-background-color, #1c1c1c);
    border-radius: 4px; }
  .asc-edit-group { display: flex; flex-direction: column; gap: 1px; min-width: 100px; }
  .asc-edit-heading { font-size: 0.7em; text-transform: uppercase; opacity: 0.65; }
  .asc-edit-opt { text-align: left; background: none; border: none; cursor: pointer;
    padding: 4px 6px; border-radius: 3px; font-size: 0.9em; color: var(--primary-text-color); }
  .asc-edit-opt:hover { background: var(--primary-color, #03a9f4); color: white; }
  .asc-edit-opt.current { font-weight: 700; }
  .asc-version { margin-top: 6px; text-align: right; font-size: 0.65em; opacity: 0.5; }
  button:focus-visible { outline: 2px solid var(--primary-color, #03a9f4); outline-offset: 1px; }
`;

// Expose the state enum for tests / debugging without importing internals.
AlexaShoppingCategoriserCard.ItemState = ItemState;

// Entry point: define the custom element and advertise it to the Lovelace card picker.


const TAG = "alexa-shopping-categoriser-card";

if (!customElements.get(TAG)) {
  customElements.define(TAG, AlexaShoppingCategoriserCard);
}

window.customCards = window.customCards || [];
window.customCards.push({
  type: TAG,
  name: "Alexa Shopping List Categoriser",
  description: "Shop-grouped, category-sorted view of your Alexa shopping list with tick and undo.",
});

// eslint-disable-next-line no-console
console.info("%c alexa-shopping-categoriser-card ", "color: white; background: #03a9f4;");
