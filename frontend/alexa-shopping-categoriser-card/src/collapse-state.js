// The always-present default shop bucket for items with no assigned store. When focusing a
// shop we keep this expanded too, since unassigned items can be picked up at any store.
const NO_PREFERENCE = "No Preference";

// Card-local manual collapse state, independent per shop and per category (Req 7.7).
// Never written back to the sensor. Composes with the server auto-collapse hint:
// - manual override (if the user has explicitly toggled) wins;
// - otherwise fall back to the server `collapsed` auto-collapse-when-empty hint.

export class CollapseState {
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
