import { renderWithMotion } from "./app-motion.js";

const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;
const USAGE_DETAIL_TTL_MS = 30_000;
const DAILY_TOKEN_DAYS = 30;
const ADMIN_TOKEN_STORAGE_KEY = "kleis_admin_token";
const FREE_TIER_STORAGE_KEY = "kleis_show_free_tier";
const REVOKED_KEYS_STORAGE_KEY = "kleis_show_revoked_keys";
const FREE_TIER_CURSOR_ID = "free-tier-group";
const REVOKED_KEYS_CURSOR_ID = "revoked-group";

const readPersistedToken = () =>
  localStorage.getItem(ADMIN_TOKEN_STORAGE_KEY) || "";

function persistToken(token) {
  localStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, token);
}

function clearPersistedToken() {
  localStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);
}

const sessionState = () => ({
  accounts: [],
  accountsLoaded: false,
  overviewReady: false,
  accountsById: new Map(),
  providerStatuses: [],
  accountUsageById: new Map(),
  keys: [],
  keysById: new Map(),
  keyUsageById: new Map(),
  keysLoaded: false,
  keyFilter: "",
  // Limits Keys to the ones that route to this account.
  keyAccountId: null,
  accountFilter: "",
  expandedAccountId: null,
  // Accounts waiting for the limits read after a reset: the server time the
  // reset was answered, and whether the wait timed out.
  limitsUpdating: new Map(),
  pendingExpandedAccountId: null,
  expandedKeyId: null,
  pendingExpandedKeyId: null,
  cursorAccountId: null,
  cursorKeyId: null,
  editingKeyId: null,
  editingAccountId: null,
  creatingKey: false,
  setupOpen: false,
  setupKeyId: null,
  // The sign-in in the Add account panel, or null while the panel is closed.
  // Every attempt is its own object, so a late answer to an abandoned one can
  // be told apart and dropped.
  signIn: null,
  // Reauthorize link URLs created this session, by account. The server only
  // returns a link's token when it is created.
  sharedReauthLinks: new Map(),
  connectLinks: [],
  // Like sharedReauthLinks, by connect link.
  sharedConnectLinks: new Map(),
  dashboardData: null,
  dashboardError: null,
  dashboardLoading: false,
  // "failures", "cache" or null: the panel open under the Overview numbers.
  overviewPanel: null,
});

const state = {
  ...sessionState(),
  token: readPersistedToken(),
  sessionActive: false,
  // The selected time range, the range of the usage each tab shows, and the
  // usage load each tab is waiting for.
  windowMs: DEFAULT_WINDOW_MS,
  loadedWindows: {},
  usageLoads: {},
  sessionRequestSeq: 0,
  pendingMutations: new Map(),
  dashboardAbort: null,
  showRevokedKeys: localStorage.getItem(REVOKED_KEYS_STORAGE_KEY) === "true",
  showFreeTier: localStorage.getItem(FREE_TIER_STORAGE_KEY) === "true",
  motionAnchor: null,
  usageDetails: new Map(),
  revealedKeyIds: new Set(),
  accountsRequestSeq: 0,
  keysRequestSeq: 0,
};

const APP_ORIGIN = window.location.origin;
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

function setShowFreeTier(show) {
  state.showFreeTier = show;
  localStorage.setItem(FREE_TIER_STORAGE_KEY, String(show));
}

function setShowRevokedKeys(show) {
  state.showRevokedKeys = show;
  localStorage.setItem(REVOKED_KEYS_STORAGE_KEY, String(show));
}

const prefetchTimers = new Map();

async function api(path, options = {}) {
  const requestSeq = state.sessionRequestSeq;
  const headers = new Headers(options.headers || {});
  headers.set("Content-Type", "application/json");
  if (state.token) headers.set("Authorization", `Bearer ${state.token}`);
  let res;
  try {
    res = await fetch(path, { ...options, headers });
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw new Error(
      globalThis.navigator?.onLine === false
        ? "You're offline"
        : "Could not reach Kleis"
    );
  }
  if (
    requestSeq === state.sessionRequestSeq &&
    res.status === 401 &&
    state.sessionActive
  ) {
    logout();
    $("#login-error").textContent = "Your session ended. Sign in again.";
  }
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  if (!res.ok) {
    const retryAfter = res.headers.get("Retry-After");
    if (res.status === 429 && retryAfter) {
      throw new Error(
        `${body?.message || "Too many requests"}. Retry in ${retryAfter}s`
      );
    }
    const error = new Error(body?.message || `Request failed (${res.status})`);
    error.status = res.status;
    error.body = body;
    throw error;
  }
  return body;
}

let toastCount = 0;

function toast(message, type = "success", action = null) {
  // Several requests failing together (say, offline) report the same error.
  for (const existing of $$("#toast-container .toast")) {
    if (
      existing.classList.contains(type) &&
      existing.firstChild?.textContent === message
    ) {
      return;
    }
  }
  const container = $("#toast-container");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.dataset.flip = `toast:${++toastCount}`;
  const text = document.createElement("span");
  text.textContent = message;
  el.append(text);
  const dismiss = () => renderWithMotion(container, () => el.remove());
  if (action) {
    const button = document.createElement("button");
    button.className = "toast-action";
    button.type = "button";
    button.textContent = action.label;
    button.addEventListener("click", () => {
      dismiss();
      action.run();
    });
    el.append(button);
  }
  renderWithMotion(container, () => container.append(el));
  setTimeout(dismiss, action ? 6000 : 3500);
}

function setButtonBusy(button, busy) {
  if (!button) return;
  button.disabled = busy;
  if (busy) button.classList.add("is-busy");
  else button.classList.remove("is-busy");
  button.setAttribute?.("aria-busy", String(busy));
}

function runAction(result) {
  Promise.resolve(result).catch((error) => {
    console.error(error);
    toast(error instanceof Error ? error.message : String(error), "error");
  });
}

const mutationKey = (operation, target) =>
  JSON.stringify([operation, String(target ?? "")]);

function mutationAttributes(operations, target = null) {
  const names = [operations].flat();
  const busy = names.some((name) =>
    state.pendingMutations.has(mutationKey(name, target))
  );
  return `data-mutation="${names.join(" ")}" data-mutation-target="${escapeHtml(target ?? "")}" aria-busy="${busy}"${busy ? " disabled" : ""}`;
}

function syncMutationControls() {
  for (const button of $$("[data-mutation]")) {
    const busy = button.dataset.mutation
      .split(" ")
      .some((operation) =>
        state.pendingMutations.has(
          mutationKey(operation, button.dataset.mutationTarget)
        )
      );
    setButtonBusy(button, busy);
  }
}

function sessionRequest() {
  const requestSeq = state.sessionRequestSeq;
  const isCurrent = () => requestSeq === state.sessionRequestSeq;
  const check = () => {
    if (!isCurrent()) throw new Error("Session changed");
  };
  const wait = async (promise) => {
    const value = await promise;
    check();
    return value;
  };
  const request = (...args) => {
    check();
    return wait(api(...args));
  };
  request.confirm = (...args) => {
    check();
    return wait(showConfirm(...args));
  };
  request.wait = wait;
  request.isCurrent = isCurrent;
  return request;
}

// Every request for a tab's usage starts here, alone or with the tab's list.
// Its result only counts while it is the tab's last one and its range is
// still selected.
function startUsageLoad(tab) {
  const load = { windowMs: state.windowMs };
  state.usageLoads[tab] = load;
  $("#btn-refresh").classList.add("refreshing");
  const isLatest = () => state.usageLoads[tab] === load;
  return {
    windowMs: load.windowMs,
    isLatest,
    isCurrent: () => isLatest() && load.windowMs === state.windowMs,
    markLoaded() {
      state.loadedWindows[tab] = load.windowMs;
    },
    finish() {
      if (isLatest()) state.usageLoads[tab] = null;
    },
  };
}

// The range of the usage a tab shows, which trails the selected one while a
// load is running or after it failed.
const shownWindow = (tab) => state.loadedWindows[tab] ?? state.windowMs;

// The breakdown of an account's or a key's usage over the range its row shows.
const usageDetail = (kind, id) =>
  state.usageDetails.get(`${kind}:${id}:${shownWindow(`${kind}s`)}`);

function runMutation(operation, target, run) {
  const key = mutationKey(operation, target);
  const existing = state.pendingMutations.get(key);
  if (existing) return existing.promise;
  const pending = {};
  state.pendingMutations.set(key, pending);
  syncMutationControls();
  pending.promise = (async () => {
    try {
      return await run();
    } finally {
      // The next session can start the same operation before this one settles.
      if (state.pendingMutations.get(key) === pending) {
        state.pendingMutations.delete(key);
        syncMutationControls();
      }
    }
  })();
  return pending.promise;
}

function mutation(operation, run, targetOf = (id) => id) {
  return async (...args) => {
    const request = sessionRequest();
    try {
      return await runMutation(operation, targetOf(...args), () =>
        run(request, ...args)
      );
    } catch (error) {
      if (request.isCurrent()) toast(error.message, "error");
    }
  };
}

let confirmResolve = null;
let confirmAnchor = null;
let confirmReturnFocus = null;

function setConfirmAnchor(element) {
  confirmAnchor = element;
}

function positionPopover(popover, anchor) {
  const width = popover.offsetWidth;
  const height = popover.offsetHeight;
  const rect = anchor?.isConnected ? anchor.getBoundingClientRect() : null;
  if (!rect?.width) {
    popover.style.left = `${Math.max(8, (innerWidth - width) / 2) + scrollX}px`;
    popover.style.top = `${innerHeight * 0.2 + scrollY}px`;
    return;
  }
  const left =
    rect.left + width <= innerWidth - 8
      ? rect.left
      : Math.max(8, rect.right - width);
  const below = rect.bottom + 6;
  const top =
    below + height > innerHeight - 8
      ? Math.max(8, rect.top - height - 6)
      : below;
  popover.style.left = `${left + scrollX}px`;
  popover.style.top = `${top + scrollY}px`;
}

function showConfirm(
  title,
  message,
  actionLabel = "Confirm",
  { extrasHtml = "", danger = false } = {}
) {
  if (confirmResolve) resolveConfirm(false);
  const toasts = $("#toast-container");
  renderWithMotion(toasts, () => toasts.replaceChildren());
  return new Promise((resolve) => {
    confirmResolve = resolve;
    const popover = $("#confirm");
    $("#confirm-title").textContent = title;
    $("#confirm-message").textContent = message;
    $("#confirm-extras").innerHTML = extrasHtml;
    const action = $("#btn-confirm-action");
    action.textContent = actionLabel;
    action.className = `btn btn-sm ${danger ? "btn-danger" : "btn-primary"}`;
    confirmReturnFocus = confirmAnchor;
    popover.hidden = false;
    positionPopover(popover, confirmAnchor);
    popover.focus();
  });
}

function resolveConfirm(value) {
  const popover = $("#confirm");
  const wasOpen = popover.hidden === false;
  popover.hidden = true;
  if (confirmResolve) {
    confirmResolve(value);
    confirmResolve = null;
  }
  if (wasOpen && confirmReturnFocus?.isConnected) confirmReturnFocus.focus();
  confirmReturnFocus = null;
}

async function copyToClipboard(text, btn, confirmation = "Copied") {
  try {
    await navigator.clipboard.writeText(text);
    if (!btn?.isConnected) {
      toast(confirmation);
      return;
    }
    btn.dataset.confirmation = "Copied";
    btn.classList.add("copy-confirmed");
    setTimeout(() => {
      btn.classList.remove("copy-confirmed");
      delete btn.dataset.confirmation;
    }, 2000);
  } catch {
    toast("Failed to copy", "error");
  }
}

function clearImportFields() {
  for (const field of $$('input[id^="import-"], textarea[id^="import-"]')) {
    field.value = "";
  }
}

function invalidateSessionRequests() {
  state.sessionRequestSeq++;
  state.dashboardAbort?.abort();
  state.accountsRequestSeq++;
  state.keysRequestSeq++;
  state.loadedWindows = {};
  state.usageLoads = {};
  state.pendingMutations.clear();
  syncMutationControls();
  state.usageDetails.clear();
  for (const timer of prefetchTimers.values()) clearTimeout(timer);
  prefetchTimers.clear();
  setButtonBusy($("#login-btn"), false);
  state.signIn = null;
  resolveConfirm(false);
}

const isLoadingUsage = () => Object.values(state.usageLoads).some(Boolean);

function logout() {
  state.sessionActive = false;
  invalidateSessionRequests();
  clearPersistedToken();
  state.token = "";
  Object.assign(state, sessionState());
  state.revealedKeyIds.clear();
  confirmAnchor = null;
  clearImportFields();
  for (const el of $$(`
    #dash-content, #attention, #accounts-list, #accounts-count,
    #keys-list, #keys-count, #connect-links-list,
    #confirm-message, #confirm-extras, #toast-container
  `)) {
    el.replaceChildren();
  }
  $("#overview-loading").hidden = true;
  $("#accounts-filter").value = "";
  $("#keys-filter").value = "";
  $("#connect-link-label").value = "";
  $("#login-gate").hidden = false;
  $("#app").classList.remove("visible");
  $("#login-token").value = "";
  $("#login-error").textContent = "";
  $("#app").dispatchEvent(new Event("logout"));
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function accountById(accountId) {
  return state.accountsById.get(accountId) || null;
}

function keyById(keyId) {
  return state.keysById.get(keyId) || null;
}

function accountUsageForId(accountId) {
  return state.accountUsageById.get(accountId) || null;
}

function usageForKey(keyId) {
  return state.keyUsageById.get(keyId) || null;
}

function isKeyActive(key) {
  if (key.revokedAt) return false;
  if (key.expiresAt && key.expiresAt < Date.now()) return false;
  return true;
}

function modelsUrlForKey(key) {
  if (!key) return null;
  if (typeof key.scopedModelsUrl === "string" && key.scopedModelsUrl.trim()) {
    return key.scopedModelsUrl;
  }
  if (
    typeof key.modelsDiscoveryToken === "string" &&
    key.modelsDiscoveryToken.trim()
  ) {
    return `${APP_ORIGIN}/api/${key.modelsDiscoveryToken}`;
  }
  return null;
}

function usageMapFromList(items, idField) {
  const map = new Map();
  if (!Array.isArray(items)) return map;
  for (const u of items) {
    if (u?.[idField]) map.set(u[idField], u);
  }
  return map;
}

const trimmedOrNull = (value) => value.trim() || null;

const parseCommaSeparatedList = (value) =>
  value
    ? Array.from(
        new Set(
          value
            .split(/[\n,]/)
            .map((item) => item.trim())
            .filter(Boolean)
        )
      )
    : [];

const checkedValues = (selector) =>
  Array.from($$(selector))
    .filter((input) => input.checked)
    .map((input) => input.value);

function parseOptionalJsonObject(raw, fieldLabel) {
  if (!raw) {
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${fieldLabel} must be valid JSON`);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${fieldLabel} must be a JSON object`);
  }

  return parsed;
}

export {
  DEFAULT_WINDOW_MS,
  USAGE_DETAIL_TTL_MS,
  DAILY_TOKEN_DAYS,
  FREE_TIER_CURSOR_ID,
  REVOKED_KEYS_CURSOR_ID,
  setShowRevokedKeys,
  readPersistedToken,
  persistToken,
  clearPersistedToken,
  state,
  setShowFreeTier,
  $,
  $$,
  prefetchTimers,
  api,
  toast,
  setButtonBusy,
  runAction,
  mutationAttributes,
  syncMutationControls,
  sessionRequest,
  runMutation,
  startUsageLoad,
  shownWindow,
  usageDetail,
  mutation,
  setConfirmAnchor,
  resolveConfirm,
  copyToClipboard,
  clearImportFields,
  invalidateSessionRequests,
  logout,
  escapeHtml,
  accountById,
  keyById,
  accountUsageForId,
  usageForKey,
  isKeyActive,
  isLoadingUsage,
  modelsUrlForKey,
  usageMapFromList,
  trimmedOrNull,
  parseCommaSeparatedList,
  checkedValues,
  parseOptionalJsonObject,
};
