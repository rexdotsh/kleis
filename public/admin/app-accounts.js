import { renderAccounts } from "./app-accounts-render.js";
import {
  $,
  accountById,
  api,
  clearImportFields,
  escapeHtml,
  mutation,
  parseOptionalJsonObject,
  runAction,
  startUsageLoad,
  state,
  toast,
  trimmedOrNull,
  usageMapFromList,
} from "./app-core.js";
import { renderKeys } from "./app-keys-render.js";
import {
  accountName,
  normalizeUsage,
  providerLabel,
  showLoading,
} from "./app-render-shared.js";
import {
  canUseReset,
  resetConfirmation,
  resetPlanKey,
  resetToast,
} from "./app-resets.js";
import {
  invalidateUsageDetails,
  pruneUsageDetails,
  renderOverviewWhenReady,
  requestUsageDetail,
} from "./app-usage.js";

const RESET_CONFIRM_RELOAD_MS = 6000;
const RESET_CONFIRM_TIMEOUT_MS = 20_000;

// Ends the wait once a limits read newer than the one shown at the reset
// arrives.
function settleLimitsUpdating() {
  for (const [id, wait] of state.limitsUpdating) {
    const fetchedAt = state.accountsById.get(id)?.quota?.fetchedAt;
    if (!state.accountsById.has(id) || (fetchedAt ?? 0) > wait.after)
      state.limitsUpdating.delete(id);
  }
}

// Marks the account's limits as updating until a read taken after
// `respondedAt` (server time) arrives, re-reading the accounts twice and
// giving up quietly at the second read.
function awaitLimitsAfterReset(accountId, respondedAt) {
  const wait = { after: respondedAt, timedOut: false };
  state.limitsUpdating.set(accountId, wait);
  renderAccounts();
  const reload = () => {
    loadAccounts().catch(() => undefined);
  };
  setTimeout(reload, RESET_CONFIRM_RELOAD_MS);
  setTimeout(() => {
    if (state.limitsUpdating.get(accountId) !== wait) return;
    wait.timedOut = true;
    renderAccounts();
    reload();
  }, RESET_CONFIRM_TIMEOUT_MS);
}

async function loadAccounts() {
  const requestSeq = ++state.accountsRequestSeq;
  const load = startUsageLoad("accounts");
  invalidateUsageDetails("account");
  invalidateUsageDetails("daily");
  if (!state.accounts.length) showLoading("accounts-list");
  try {
    const [accountsResult, usageResult] = await Promise.allSettled([
      api("/admin/accounts"),
      api(`/admin/accounts/usage?windowMs=${load.windowMs}`),
    ]);

    if (accountsResult.status !== "fulfilled") {
      const error = accountsResult.reason;
      throw error instanceof Error ? error : new Error(String(error));
    }
    if (requestSeq !== state.accountsRequestSeq) return;

    const accounts = accountsResult.value.accounts || [];
    const missingQuotas = new Set(
      accounts.filter((account) => !account.quota).map((account) => account.id)
    );
    state.accounts = accounts.map((account) => ({
      ...account,
      quota: account.quota || state.accountsById.get(account.id)?.quota,
      profile: account.profile || state.accountsById.get(account.id)?.profile,
      resets: account.quota
        ? (account.claudeResets ?? account.codexResets)
        : state.accountsById.get(account.id)?.resets,
    }));
    state.accountsById = usageMapFromList(state.accounts, "id");
    for (const id of state.sharedReauthLinks.keys()) {
      if (!state.accountsById.get(id)?.reauthLink)
        state.sharedReauthLinks.delete(id);
    }
    state.connectLinks = accountsResult.value.connectLinks || [];
    const openLinkIds = new Set(state.connectLinks.map((link) => link.id));
    for (const id of state.sharedConnectLinks.keys()) {
      if (!openLinkIds.has(id)) state.sharedConnectLinks.delete(id);
    }
    settleLimitsUpdating();
    pruneUsageDetails("account", state.accountsById);
    pruneUsageDetails("daily", state.accountsById);
    state.providerStatuses = accountsResult.value.providers || [];

    if (load.isCurrent()) {
      if (usageResult.status === "fulfilled") {
        state.accountUsageById = usageMapFromList(
          usageResult.value.usage,
          "providerAccountId"
        );
        load.markLoaded();
      } else {
        toast(
          usageResult.reason?.message || "Failed to load account usage",
          "error"
        );
      }
    }

    renderAccounts();
    if (state.keysLoaded) {
      renderKeys();
    }
    runAction(finishAccountLoad(requestSeq, missingQuotas));
    return accounts;
  } catch (e) {
    if (requestSeq !== state.accountsRequestSeq) return;
    if (!state.accounts.length)
      $("#accounts-list").innerHTML =
        `<div class="empty-state"><p class="err">${escapeHtml(e.message)}</p></div>`;
    toast(e.message, "error");
    state.accountsLoaded = true;
    renderOverviewWhenReady();
  } finally {
    load.finish();
  }
}

async function finishAccountLoad(requestSeq, missingQuotas) {
  await loadMissingQuotas(requestSeq, missingQuotas);
  if (requestSeq !== state.accountsRequestSeq) return;
  state.accountsLoaded = true;
  renderOverviewWhenReady();
}

// /admin/accounts returns cached limit snapshots without waiting on providers;
// accounts without one yet (after a deploy, or a new account) fill in here.
async function loadMissingQuotas(requestSeq, missingQuotas) {
  const missing = state.accounts.some(
    (account) =>
      (account.provider === "codex" || account.provider === "claude") &&
      (!account.quota || missingQuotas.has(account.id))
  );
  if (!missing) return;
  try {
    const { quotas, profiles, claudeResets, codexResets } = await api(
      "/admin/accounts/quotas"
    );
    if (requestSeq !== state.accountsRequestSeq) return;
    let changed = false;
    for (const account of state.accounts) {
      const quota = quotas?.[account.id];
      if (quota) {
        account.quota = quota;
        changed = true;
      }
      const profile = profiles?.[account.id];
      if (profile) {
        account.profile = profile;
        changed = true;
      }
      account.resets = claudeResets[account.id] ?? codexResets[account.id];
    }
    settleLimitsUpdating();
    if (changed) {
      renderAccounts();
      if (state.keysLoaded) renderKeys();
    }
  } catch (e) {
    if (requestSeq !== state.accountsRequestSeq) return;
    toast(`Failed to load account limits: ${e.message}`, "error");
  }
}

async function loadAccountUsage() {
  const load = startUsageLoad("accounts");
  try {
    const usage = await api(`/admin/accounts/usage?windowMs=${load.windowMs}`);
    if (!load.isCurrent()) return;
    const byId = usageMapFromList(usage.usage, "providerAccountId");
    const expanded = state.expandedAccountId;
    if (expanded && normalizeUsage(byId.get(expanded)).requestCount > 0)
      await requestUsageDetail("account", expanded, { notify: false });
    if (!load.isCurrent()) return;
    state.accountUsageById = byId;
    load.markLoaded();
    renderAccounts();
  } catch (e) {
    if (load.isCurrent()) toast(e.message, "error");
  } finally {
    load.finish();
  }
}

// Keys without a pin follow the primary, so both lists change.
const showPrimary = (provider, id) => {
  for (const account of state.accounts) {
    if (account.provider === provider) account.isPrimary = account.id === id;
  }
  renderAccounts();
  if (state.keysLoaded) renderKeys();
};

// Switches at once and rolls back if the server refuses; the toast offers
// an undo instead of asking first.
async function setPrimaryAction(request, id, { isUndo = false } = {}) {
  const account = accountById(id);
  if (!account || account.isPrimary) return;
  const previous = state.accounts.find(
    (candidate) =>
      candidate.provider === account.provider && candidate.isPrimary
  );
  const name = account.label || account.accountId || id;
  showPrimary(account.provider, id);
  document
    .querySelector(`#accounts-list [data-account-id="${id}"] .dot.primary`)
    ?.classList.add("pop");
  try {
    await request(`/admin/accounts/${id}/primary`, { method: "POST" });
    toast(
      `${name} is now the primary ${providerLabel(account.provider)} account`,
      "success",
      previous && !isUndo
        ? {
            label: "Undo",
            run: () => setPrimary(previous.id, { isUndo: true }),
          }
        : null
    );
  } catch (e) {
    if (!request.isCurrent()) return;
    showPrimary(account.provider, previous?.id ?? null);
    toast(e.message, "error");
  }
}

async function toggleProviderAction(request, provider, enabled) {
  if (!enabled) {
    const confirmed = await request.confirm(
      `Disable ${providerLabel(provider)}?`,
      `All ${providerLabel(provider)} accounts stop receiving proxy traffic and its models disappear from model registries. You can re-enable it at any time.`,
      "Disable",
      { danger: true }
    );
    if (!confirmed) return;
  }

  const status = state.providerStatuses.find(
    (entry) => entry.provider === provider
  );
  const previous = status?.enabled;
  if (status) status.enabled = enabled;
  document
    .querySelector(
      `[data-action="toggle-provider"][data-provider="${provider}"]`
    )
    ?.setAttribute("aria-checked", String(enabled));
  setTimeout(() => {
    if (request.isCurrent()) renderAccounts();
  }, 180);
  try {
    await request(`/admin/accounts/providers/${provider}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled }),
    });
    toast(`${providerLabel(provider)} ${enabled ? "enabled" : "disabled"}`);
    await loadAccounts();
  } catch (e) {
    if (!request.isCurrent()) return;
    if (status) status.enabled = previous;
    renderAccounts();
    toast(e.message, "error");
  }
}

async function deleteAccountAction(request, id) {
  const account = accountById(id);
  const name = account?.label || account?.accountId || id;
  const confirmed = await request.confirm(
    "Remove account?",
    `Remove "${name}" and its stored tokens. This cannot be undone.`,
    "Remove",
    { danger: true }
  );
  if (!confirmed) return;

  await request(`/admin/accounts/${id}`, { method: "DELETE" });
  toast("Account removed");
  await loadAccounts();
}

async function shareReauthLinkAction(request, id) {
  const account = accountById(id);
  if (account?.provider !== "claude") {
    toast("Reauthorize links are only available for Claude accounts", "error");
    return;
  }
  const confirmed = await request.confirm(
    "Share reauthorize link?",
    `Anyone with the link can sign "${accountName(account)}" in again, once, within 7 days. They must use the same Claude account and organization.${account.reauthLink ? " The current link stops working." : ""}`,
    "Create link"
  );
  if (!confirmed) return;

  const data = await request(`/admin/accounts/${id}/reauth-link`, {
    method: "POST",
  });
  state.sharedReauthLinks.set(id, data.reauthLink.url);
  state.expandedAccountId = id;
  toast("Reauthorize link created");
  await loadAccounts();
}

async function revokeReauthLinkAction(request, id) {
  const account = accountById(id);
  const confirmed = await request.confirm(
    "Revoke reauthorize link?",
    `The link for "${account ? accountName(account) : id}" stops working immediately.`,
    "Revoke",
    { danger: true }
  );
  if (!confirmed) return;

  await request(`/admin/accounts/${id}/reauth-link`, { method: "DELETE" });
  state.sharedReauthLinks.delete(id);
  toast("Reauthorize link revoked");
  await loadAccounts();
}

async function createConnectLinkAction(request) {
  const input = $("#connect-link-label");
  const data = await request("/admin/accounts/connect-links", {
    method: "POST",
    body: JSON.stringify({
      provider: state.signIn.provider,
      label: input.value.trim(),
    }),
  });
  state.sharedConnectLinks.set(data.connectLink.id, data.connectLink.url);
  input.value = "";
  toast("Connect link created");
  await loadAccounts();
}

async function revokeConnectLinkAction(request, id) {
  const link = state.connectLinks.find((candidate) => candidate.id === id);
  const confirmed = await request.confirm(
    "Revoke connect link?",
    `The link for "${link?.label ?? id}" stops working immediately.`,
    "Revoke",
    { danger: true }
  );
  if (!confirmed) return;

  await request(`/admin/accounts/connect-links/${id}`, { method: "DELETE" });
  toast("Connect link revoked");
  await loadAccounts();
}

async function refreshAccountAction(request, id) {
  await request(`/admin/accounts/${id}/refresh`, { method: "POST" });
  toast("Token refreshed");
  await loadAccounts();
}

async function useResetAction(request, accountId) {
  let account = accountById(accountId);
  if (!canUseReset(account)) return;
  // Limits can load while the dialog is open, so the answer only counts for
  // the reset and limits it showed.
  let confirmedPlan = null;
  while (resetPlanKey(account) !== confirmedPlan) {
    const message = confirmedPlan
      ? "The limits or the reset just changed. Check again."
      : "";
    confirmedPlan = resetPlanKey(account);
    const { title, ...options } = resetConfirmation(account);
    const confirmed = await request.confirm(
      title,
      message,
      "Use reset",
      options
    );
    if (!confirmed) return;
    account = accountById(accountId);
    if (!canUseReset(account)) {
      toast("That reset is no longer available. None was spent.", "error");
      return;
    }
  }
  try {
    const used = await request(
      `/admin/accounts/${accountId}/tracking/${account.provider}/reset-credits/consume`,
      {
        method: "POST",
        body: JSON.stringify({ resetId: account.resets.offer.grantId }),
      }
    );
    toast(...resetToast(used));
    if (["used", "already_used"].includes(used.outcome))
      awaitLimitsAfterReset(accountId, used.respondedAt);
  } finally {
    if (request.isCurrent()) await loadAccounts();
  }
}

async function toggleAutoResetsAction(request, id) {
  const account = accountById(id);
  if (!account) return;
  const autoUseResets = !account.autoUseResets;
  if (autoUseResets) {
    const early =
      account.provider === "claude"
        ? "or in the last 2 hours before one expires"
        : "or one expires within 2 hours while any limit is full";
    const confirmed = await request.confirm(
      `Use resets on ${accountName(account)} automatically?`,
      `Kleis uses a saved reset by itself when the weekly limit is full with over 6 hours left, ${early}. At most one an hour.`,
      "Turn on"
    );
    if (!confirmed) return;
  }
  await request(`/admin/accounts/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ autoUseResets }),
  });
  // The list may have been loaded again meanwhile.
  const current = accountById(id);
  if (current) current.autoUseResets = autoUseResets;
  renderAccounts();
}

function startEditAccount(id) {
  if (!accountById(id)) {
    toast("Account was not found", "error");
    return;
  }
  state.expandedAccountId = id;
  state.editingAccountId = id;
  renderAccounts();
  $("#edit-account-label")?.focus?.();
}

function cancelEditAccount() {
  state.editingAccountId = null;
  renderAccounts();
}

async function saveAccountEditsAction(request) {
  const accountId = state.editingAccountId;
  if (!accountId) {
    toast("Account was not found", "error");
    return;
  }

  const label = trimmedOrNull($("#edit-account-label").value);
  const editableAccountId = trimmedOrNull($("#edit-account-account-id").value);
  const metadataRaw = $("#edit-account-metadata").value.trim();

  let metadata;
  try {
    metadata = parseOptionalJsonObject(metadataRaw, "Metadata");
  } catch (error) {
    toast(error.message, "error");
    return;
  }

  await request(`/admin/accounts/${accountId}`, {
    method: "PATCH",
    body: JSON.stringify({ label, accountId: editableAccountId, metadata }),
  });
  state.editingAccountId = null;
  toast("Account updated");
  await loadAccounts();
}

async function importAccountAction(request) {
  const { provider } = state.signIn;
  const accessToken = $("#import-access-token").value.trim();
  const refreshToken = $("#import-refresh-token").value.trim();
  const expiresAtRaw = $("#import-expires-at").value.trim();
  const accountId = trimmedOrNull($("#import-account-id").value);
  const label = trimmedOrNull($("#import-label").value);
  const metadataRaw = $("#import-metadata").value.trim();

  const isClaude = provider === "claude";
  if (!accessToken || (!isClaude && !refreshToken)) {
    toast(
      isClaude
        ? "Access token is required"
        : "Access and refresh tokens are required",
      "error"
    );
    return;
  }
  if (isClaude && !expiresAtRaw) {
    toast("Expires at is required for Claude tokens", "error");
    return;
  }

  const expiresAt = expiresAtRaw
    ? Number(expiresAtRaw)
    : Date.now() + 60 * 60 * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
    toast("Expires at must be a valid unix timestamp", "error");
    return;
  }

  let metadata;
  try {
    metadata = parseOptionalJsonObject(metadataRaw, "Metadata");
  } catch (error) {
    toast(error.message, "error");
    return;
  }

  const body = { accessToken, expiresAt };
  if (!isClaude) body.refreshToken = refreshToken;
  if (accountId) body.accountId = accountId;
  if (label) body.label = label;
  if (metadata) body.metadata = metadata;

  await request(`/admin/accounts/${provider}/import`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  toast("Account imported");
  clearImportFields();
  await loadAccounts();
}

const setPrimary = mutation("set-primary", setPrimaryAction);
const toggleProvider = mutation("toggle-provider", toggleProviderAction);
const deleteAccount = mutation("delete-account", deleteAccountAction);
const refreshAccount = mutation("refresh-account", refreshAccountAction);
const shareReauthLink = mutation("share-reauth-link", shareReauthLinkAction);
const revokeReauthLink = mutation("revoke-reauth-link", revokeReauthLinkAction);
const createConnectLink = mutation(
  "create-connect-link",
  createConnectLinkAction,
  () => null
);
const revokeConnectLink = mutation(
  "revoke-connect-link",
  revokeConnectLinkAction
);
const useReset = mutation("use-reset", useResetAction);
const toggleAutoResets = mutation("toggle-auto-resets", toggleAutoResetsAction);
const saveAccountEdits = mutation(
  "save-account",
  saveAccountEditsAction,
  () => state.editingAccountId
);

const importAccount = mutation(
  "import-account",
  importAccountAction,
  () => null
);

export {
  loadAccounts,
  loadAccountUsage,
  startEditAccount,
  cancelEditAccount,
  setPrimary,
  toggleProvider,
  deleteAccount,
  refreshAccount,
  shareReauthLink,
  revokeReauthLink,
  createConnectLink,
  revokeConnectLink,
  useReset,
  toggleAutoResets,
  saveAccountEdits,
  importAccount,
};
