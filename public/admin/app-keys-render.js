import {
  isAccountVisible,
  isFreeTierAccount,
} from "./app-account-visibility.js";
import {
  $,
  $$,
  checkedValues,
  escapeHtml,
  isKeyActive,
  modelsUrlForKey,
  mutationAttributes,
  state,
  syncMutationControls,
  usageForKey,
  shownWindow,
  accountById,
} from "./app-core.js";
import {
  DAY_MS,
  PROVIDERS,
  accountLabel,
  accountName,
  actionMutationAttributes,
  dateInputValue,
  disclosureHeadingHtml,
  fact,
  formFoot,
  formRow,
  hasTraffic,
  icon,
  kbd,
  keyColumnsHtml,
  keyName,
  maskKey,
  normalizeUsage,
  providerLabel,
  providerName,
  relativeTime,
  renderPreservingForm,
  requestsCellHtml,
  shortDate,
  shortId,
  untilText,
  tokensFact,
  usageFact,
  usageWindowLabel,
} from "./app-render-shared.js";
import { renderWithMotion } from "./app-motion.js";
import {
  areRoutesPending,
  keyRoutes,
  keysUsing,
  routeIssue,
} from "./app-routes.js";
import { requestUsageDetail } from "./app-usage.js";
import { usageSlotHtml } from "./app-usage-render.js";

const KEY_SCOPE_FORMS = {
  create: {
    providerSelector: ".key-scope-provider",
    pinSelector: ".key-account-pin",
    accountSelector: ".key-scope-account",
    accountContainer: "#key-account-scopes",
  },
  edit: {
    providerSelector: ".edit-key-scope-provider",
    pinSelector: ".edit-key-account-pin",
    accountSelector: ".edit-key-scope-account",
    accountContainer: "#edit-key-account-scopes",
  },
};

function renderKeyAccess(mode, key) {
  const container = $(KEY_SCOPE_FORMS[mode].accountContainer);
  if (container) container.innerHTML = keyAccessHtml(mode, key);
}

function accessNote({ on, hasAccounts, pinned, pinnedDisabled }) {
  if (!on) return { text: "No access", cls: "" };
  if (!hasAccounts) return { text: "No account connected", cls: "warn" };
  if (pinnedDisabled) return { text: "Account disabled", cls: "warn" };
  return pinned
    ? { text: "Always this account", cls: "" }
    : { text: "Follows the primary", cls: "" };
}

const accessNoteHtml = (note) =>
  `<span class="access-note${note.cls ? ` ${note.cls}` : ""}">${note.text}</span>`;

// One line per provider: whether the key may use it, and through which
// account. Pins only apply to their own provider.
function keyAccessHtml(mode, key = null) {
  const config = KEY_SCOPE_FORMS[mode];
  const allowed = key?.providerScopes?.length
    ? new Set(key.providerScopes)
    : null;
  const selectedIds = new Set(key?.accountScopes || []);
  const formId = mode === "create" ? "create-key" : `edit-key:${key?.id}`;
  const current = $(config.accountContainer);
  const keepIds = new Set(selectedIds);
  if (current?.closest?.("[data-form]")?.dataset.form === formId) {
    for (const select of current.querySelectorAll(config.pinSelector)) {
      if (select.value) keepIds.add(select.value);
    }
  }
  const knownIds = new Set(state.accounts.map((account) => account.id));
  const unavailableIds =
    mode === "edit"
      ? Array.from(selectedIds).filter((id) => !knownIds.has(id))
      : [];

  const rows = PROVIDERS.map((provider) => {
    const on = !allowed || allowed.has(provider);
    const connected = state.accounts.filter(
      (account) => account.provider === provider
    );
    const accounts = connected
      .filter((account) =>
        isAccountVisible(account, { showFreeTier: state.showFreeTier, keepIds })
      )
      .sort(
        (left, right) =>
          Number(right.isPrimary) - Number(left.isPrimary) ||
          left.createdAt - right.createdAt
      );
    const primary = accounts.find((account) => account.isPrimary);
    const pinned = accounts.find((account) => selectedIds.has(account.id));
    const name = providerLabel(provider);
    const first = connected.length
      ? `Primary account${primary ? ` (${escapeHtml(accountLabel(primary))})` : ""}`
      : "No accounts connected";
    const options = accounts
      .map(
        (account) =>
          `<option value="${account.id}"${account === pinned ? " selected" : ""}${account.enabled === false ? ' data-disabled="true"' : ""}>${escapeHtml(accountLabel(account))}${isFreeTierAccount(account) ? " (free)" : ""}${account.enabled === false ? " (disabled)" : ""}</option>`
      )
      .join("");
    const note = accessNote({
      on,
      hasAccounts: connected.length > 0,
      pinned: Boolean(pinned),
      pinnedDisabled: pinned?.enabled === false,
    });
    return `<div class="access-row${on ? "" : " off"}" data-provider="${provider}">
        <label class="access-provider"><input type="checkbox" role="switch" class="toggle ${config.providerSelector.slice(1)}" value="${provider}"${on ? " checked" : ""}><span>${name}</span></label>
        <select class="field-input ${config.pinSelector.slice(1)}" data-provider="${provider}" data-has-accounts="${connected.length > 0}" aria-label="${name} account"${on && connected.length ? "" : " disabled"}><option value="">${first}</option>${options}</select>
        ${accessNoteHtml(note)}
      </div>`;
  }).join("");
  const preserved = unavailableIds
    .map(
      (id) =>
        `<label class="scope-check"><input type="checkbox" value="${escapeHtml(id)}" class="${config.accountSelector.slice(1)}" data-preserved-scope="true" checked> Keep the pin to ${escapeHtml(shortId(id))}, which is not in the loaded account list</label>`
    )
    .join("");
  const freeCount = state.accounts.filter(isFreeTierAccount).length;
  const toggle = freeCount
    ? `<button class="link small free-tier-toggle" type="button" data-action="toggle-free-tier" aria-pressed="${state.showFreeTier}" title="Primary accounts and current pins stay visible. Routing is unchanged.">${state.showFreeTier ? "Hide" : "Show"} free tier (${freeCount})</button>`
    : "";
  return `${rows}${preserved}${toggle}`;
}

// null when every provider is on (no restriction); [] when none is.
function selectedProviderScopes(mode) {
  const toggles = Array.from($$(KEY_SCOPE_FORMS[mode].providerSelector));
  const on = toggles
    .filter((toggle) => toggle.checked)
    .map((toggle) => toggle.value);
  return on.length === toggles.length ? null : on;
}

function selectedAccountScopes(mode) {
  const config = KEY_SCOPE_FORMS[mode];
  const pinned = Array.from($$(config.pinSelector))
    .filter((select) => select.value && !select.disabled)
    .map((select) => select.value);
  return [...pinned, ...checkedValues(config.accountSelector)];
}

function syncScopedAccountAvailability(mode) {
  const config = KEY_SCOPE_FORMS[mode];
  for (const toggle of $$(config.providerSelector)) {
    const row = toggle.closest(".access-row");
    const select = row?.querySelector("select");
    if (!(row && select)) continue;
    const on = toggle.checked;
    const hasAccounts = select.dataset.hasAccounts === "true";
    row.classList.toggle("off", !on);
    select.disabled = !(on && hasAccounts);
    const note = accessNote({
      on,
      hasAccounts,
      pinned: Boolean(select.value),
      pinnedDisabled: select.selectedOptions[0]?.dataset.disabled === "true",
    });
    const noteEl = row.querySelector(".access-note");
    if (noteEl) {
      noteEl.textContent = note.text;
      noteEl.className = `access-note${note.cls ? ` ${note.cls}` : ""}`;
    }
  }
}

function keyFormHtml(mode, key = null) {
  const create = mode === "create";
  const prefix = create ? "key-" : "edit-key-";
  const rows = [
    formRow(
      "Label",
      "Shown in lists and usage.",
      `<input id="${prefix}label" class="field-input" type="text" maxlength="120" placeholder="my-laptop" autocomplete="off" value="${escapeHtml(key?.label || "")}">`,
      `${prefix}label`
    ),
    formRow(
      "Access",
      "Switch a provider off to block it. Each provider uses its primary account unless you pick one.",
      `<div id="${prefix}account-scopes" class="access">${keyAccessHtml(mode, key)}</div>`
    ),
    formRow(
      "Models",
      "Comma separated. Leave empty to allow every model.",
      `<input id="${prefix}model-scopes" class="field-input mono" type="text" placeholder="All models" autocomplete="off" spellcheck="false" value="${escapeHtml(key?.modelScopes?.join(", ") || "")}">`,
      `${prefix}model-scopes`
    ),
    create
      ? ""
      : formRow(
          "Expires",
          "Leave empty for a key that never expires.",
          `<input id="edit-key-expires-at" class="field-input field-date" type="date" value="${key.expiresAt ? dateInputValue(key.expiresAt) : ""}">`,
          "edit-key-expires-at"
        ),
  ];
  const submit = create
    ? `<button id="btn-submit-key" class="btn btn-primary btn-sm" data-action="submit-key" ${mutationAttributes("submit-key")} type="button">Create key</button>`
    : `<button id="btn-save-key" class="btn btn-primary btn-sm" data-action="save-key" data-key-id="${key.id}" ${mutationAttributes("save-key", key.id)} type="button">Save</button>`;
  return `<div class="${create ? "create-form" : "detail"} inline-form" data-flip="${create ? "create-key" : `detail:${key.id}`}" data-form="${create ? "create-key" : `edit-key:${key.id}`}"${key ? ` data-detail-for="${key.id}"` : ""}>
    ${create ? '<div class="form-title">New API key</div>' : ""}
    <div class="form-rows">${rows.join("")}</div>
    ${formFoot(submit, create ? "cancel-create-key" : "cancel-edit-key")}
  </div>`;
}

// The account behind a route and what is wrong with it, if anything.
function routeHtml(route) {
  const issue = routeIssue(route);
  const name = route.account
    ? escapeHtml(accountName(route.account))
    : '<span class="muted">none</span>';
  const title = [
    providerName(route.provider),
    route.pinned ? "always this account" : "follows the primary",
    issue?.text,
    issue?.when,
  ]
    .filter(Boolean)
    .join(", ");
  return `<span class="route" title="${escapeHtml(title)}"><span class="dot ${issue?.severity ?? ""}"></span><span class="ellipsis">${name}</span>${issue?.severity ? `<span class="small ellipsis ${issue.severity}">${escapeHtml(issue.text)}</span>` : route.pinned ? "" : '<span class="tag">Primary</span>'}</span>`;
}

const ROUTE_PENDING_HTML =
  '<span class="bone" style="width:60%" aria-label="Loading accounts"></span>';

const routeCellHtml = (key, routes, provider) => {
  const route = routes.find((candidate) => candidate.provider === provider);
  const pending = route && areRoutesPending();
  const html = pending
    ? ROUTE_PENDING_HTML
    : route
      ? routeHtml(route)
      : '<span class="muted">\u2014</span>';
  return `<span class="d" data-flip="route:${key.id}:${provider}:${pending ? "pending" : "known"}">${html}</span>`;
};

const modelCountText = (key) =>
  key.modelScopes?.length
    ? `${key.modelScopes.length} model${key.modelScopes.length === 1 ? "" : "s"}`
    : "";

function routeFact(route) {
  const { provider, account, pinned } = route;
  const label = `${escapeHtml(providerName(provider))} goes to`;
  if (areRoutesPending()) return fact(label, ROUTE_PENDING_HTML);
  const issue = routeIssue(route);
  return fact(
    label,
    account
      ? `<button class="link ellipsis" type="button" data-action="show-account" data-account-id="${account.id}">${escapeHtml(accountName(account))}</button>`
      : "No account",
    [
      pinned ? "always this account" : "follows the primary",
      issue?.severity &&
        `<span class="${issue.severity}">${escapeHtml(issue.text)}</span>`,
      escapeHtml(issue?.when),
    ]
  );
}

function keyMatches(key, filter) {
  return [
    key.label,
    key.key,
    key.id,
    ...(key.modelScopes || []),
    ...keyRoutes(key).flatMap(({ provider, account }) => [
      provider,
      account && accountName(account),
      account?.metadata?.email,
    ]),
  ].some((value) => value && String(value).toLowerCase().includes(filter));
}

function keyFacts(key) {
  let expiry;
  if (key.revokedAt) {
    expiry = fact("Revoked", shortDate(key.revokedAt), [
      escapeHtml(relativeTime(key.revokedAt)),
    ]);
  } else if (key.expiresAt) {
    const expired = key.expiresAt <= Date.now();
    expiry = fact(
      "Expires",
      expired
        ? '<span class="err">Expired</span>'
        : escapeHtml(untilText(key.expiresAt)),
      [shortDate(key.expiresAt)]
    );
  } else {
    expiry = fact("Expires", "Never");
  }
  return [
    usageFact(usageForKey(key.id), shownWindow("keys")),
    tokensFact(usageForKey(key.id)),
    ...keyRoutes(key).map(routeFact),
    key.modelScopes?.length
      ? fact("Models", modelCountText(key), [
          `<span title="${escapeHtml(key.modelScopes.join(", "))}">${escapeHtml(key.modelScopes.join(", "))}</span>`,
        ])
      : fact("Models", "All"),
    expiry,
    fact("Created", key.createdAt ? shortDate(key.createdAt) : "\u2014", [
      `<span class="mono">${escapeHtml(maskKey(key.key))}</span>`,
      `<span class="mono" title="${escapeHtml(key.id)}">${escapeHtml(key.id)}</span>`,
    ]),
  ].join("");
}

function keyDetailHtml(key) {
  if (state.editingKeyId === key.id) return keyFormHtml("edit", key);
  const revealed = state.revealedKeyIds.has(key.id);
  const button = (label, action, shortcut = "", cls = "btn btn-ghost btn-sm") =>
    `<button class="${cls}" data-action="${action}" data-key-id="${key.id}" ${actionMutationAttributes(action, key.id)} type="button">${label}${shortcut ? kbd(shortcut) : ""}</button>`;
  const keyLine = revealed
    ? `<div class="key-line" data-flip="secret"><code>${escapeHtml(key.key)}</code>${button("Copy", "copy-key")}${button("Hide", "toggle-key")}</div>`
    : "";
  const actions = keyMenuItems(key)
    .filter(
      (item) =>
        item &&
        item !== "separator" &&
        !["copy-models-url", "open-setup"].includes(item.action)
    )
    .map((item) =>
      button(
        item.label,
        item.action,
        item.shortcut,
        `btn btn-ghost btn-sm${item.danger ? " btn-remove" : ""}`
      )
    );
  return `<div class="detail" data-detail-for="${key.id}" data-flip="detail:${key.id}">
    ${keyLine}
    <div class="facts">${keyFacts(key)}</div>
    ${hasTraffic(usageForKey(key.id)) ? `<div class="usage-slot usage-grid" data-flip="usage" data-usage-for="key:${key.id}">${usageSlotHtml("key", key.id)}</div>` : ""}
    <div class="actions" data-flip="actions">${actions.join("")}<div class="right"><span>Collapse <span class="kbd">esc</span></span></div></div>
  </div>`;
}

function keyRowHtml(key) {
  const revoked = Boolean(key.revokedAt);
  const active = isKeyActive(key);
  const open = state.expandedKeyId === key.id;
  const usage = usageForKey(key.id);
  const metrics = normalizeUsage(usage);
  const expiringSoon =
    active && key.expiresAt && key.expiresAt - Date.now() < 3 * DAY_MS;
  let dot = "";
  if (!active) dot = "off";
  else if (expiringSoon) dot = "warn";
  let tag = "";
  if (revoked) tag = "Revoked";
  else if (!active) tag = "Expired";
  else if (key.expiresAt) tag = `Expires ${untilText(key.expiresAt)}`;
  const lastUsed = metrics.lastRequestAt
    ? relativeTime(metrics.lastRequestAt)
    : "\u2014";
  const name = keyName(key);
  const cursor = state.cursorKeyId === key.id ? " cursor" : "";
  const routes = active ? keyRoutes(key) : [];
  const models = modelCountText(key);
  const phoneRoutes = areRoutesPending()
    ? ['<span class="updating">Loading accounts\u2026</span>']
    : routes.map((route) => {
        const severity = routeIssue(route)?.severity;
        const text = `${providerName(route.provider)} ${route.account ? accountName(route.account) : "none"}`;
        return severity
          ? `<span class="${severity}">${escapeHtml(text)}</span>`
          : escapeHtml(text);
      });
  const phoneParts = [
    ...(active ? phoneRoutes : []),
    metrics.lastRequestAt && escapeHtml(lastUsed),
  ].filter(Boolean);

  return `<div data-carry="key:${key.id}" class="row t-key${open ? " open" : ""}${active || open ? "" : " dim"}${revoked ? " revoked" : ""}${cursor}" data-key-id="${key.id}" data-flip="key:${key.id}" tabindex="0" role="button" aria-expanded="${open}">
    <span class="name"><span class="dot ${dot}" data-carry="dot:${key.id}"></span><span class="ellipsis">${escapeHtml(name)}</span>${tag ? `<span class="tag${expiringSoon ? " warn" : ""}">${escapeHtml(tag)}</span>` : ""}${models ? `<span class="tag" title="${escapeHtml(key.modelScopes.join(", "))}">${models}</span>` : ""}</span>
    ${PROVIDERS.map((provider) => routeCellHtml(key, routes, provider)).join("")}
    <span class="num">${revoked && !metrics.requestCount ? '<span class="muted">\u2014</span>' : requestsCellHtml(usage)}</span>
    <span class="num muted d">${escapeHtml(lastUsed)}</span>
    <button class="more" type="button" data-menu="key" data-key-id="${key.id}" aria-label="Actions for ${escapeHtml(name)}" aria-haspopup="menu" aria-expanded="false">${icon("more")}</button>
    <span class="l2">${phoneParts.join(" \u00b7 ")}</span>
  </div>${open ? keyDetailHtml(key) : ""}`;
}

function compareKeys(a, b) {
  const rank = (key) => {
    if (key.revokedAt) return 2;
    return isKeyActive(key) ? 0 : 1;
  };
  const aUsage = normalizeUsage(usageForKey(a.id));
  const bUsage = normalizeUsage(usageForKey(b.id));
  return (
    rank(a) - rank(b) ||
    bUsage.requestCount - aUsage.requestCount ||
    (bUsage.lastRequestAt ?? 0) - (aUsage.lastRequestAt ?? 0) ||
    (b.createdAt ?? 0) - (a.createdAt ?? 0)
  );
}

function renderKeys() {
  const { keys, showRevokedKeys } = state;
  const activeCount = keys.filter(isKeyActive).length;
  const filter = state.keyFilter.trim().toLowerCase();
  $("#keys-count").textContent = String(activeCount);
  const account = accountById(state.keyAccountId);
  const matches = (account ? keysUsing(account.id) : [...keys])
    .filter((key) => !filter || keyMatches(key, filter))
    .sort(compareKeys);
  const listed = matches.filter((key) => filter || !key.revokedAt);
  const revoked = filter ? [] : matches.filter((key) => key.revokedAt);
  const open =
    showRevokedKeys ||
    revoked.some(
      (key) => key.id === state.expandedKeyId || key.id === state.editingKeyId
    );
  const visible = [...listed, ...(open ? revoked : [])];
  const visibleIds = new Set(visible.map((key) => key.id));
  for (const id of state.revealedKeyIds) {
    if (!visibleIds.has(id)) state.revealedKeyIds.delete(id);
  }

  const createForm = state.creatingKey ? keyFormHtml("create") : "";
  let body;
  if (!keys.length) {
    body = createForm
      ? ""
      : '<div class="empty-state" data-flip="empty"><p>No API keys yet.</p><button class="btn btn-primary btn-sm" type="button" data-action="open-create-key">Create a key</button></div>';
  } else if (matches.length) {
    body =
      listed.length || open
        ? `${keyColumnsHtml(`Requests ${escapeHtml(usageWindowLabel(shownWindow("keys")))}`)}<div class="group-rows">${listed.map(keyRowHtml).join("")}</div>`
        : "";
    if (revoked.length) {
      body += `<section class="revoked-group" aria-label="Revoked keys">
        ${disclosureHeadingHtml({ id: "revoked", label: "Revoked", count: revoked.length, open, cursor: state.cursorKeyId, action: "toggle-revoked" })}
        <div id="revoked-rows" class="group-rows disclosure-rows" data-flip="rows:revoked"${open ? "" : " hidden"}>${open ? revoked.map(keyRowHtml).join("") : ""}</div>
      </section>`;
    }
  } else {
    const reason = filter
      ? `match \u201c${escapeHtml(state.keyFilter.trim())}\u201d`
      : "route here";
    body = `<div class="empty-state" data-flip="empty"><p>No keys ${reason}.</p><button class="link small" type="button" data-action="clear-filter">Clear filter</button></div>`;
  }

  if (account)
    body = `<p class="list-note muted" data-flip="note">Keys that go to ${escapeHtml(accountName(account))} \u00b7 <button class="link small" type="button" data-action="clear-filter">Show all keys</button></p>${body}`;

  const list = $("#keys-list");
  renderWithMotion(
    $("#panel-keys"),
    () => renderPreservingForm(list, `${createForm}${body}`),
    {
      anchor: state.motionAnchor,
    }
  );
  syncMutationControls();
  if (state.creatingKey) syncScopedAccountAvailability("create");
  if (state.editingKeyId) syncScopedAccountAvailability("edit");
  const expanded = state.expandedKeyId;
  if (
    expanded &&
    expanded !== state.editingKeyId &&
    visibleIds.has(expanded) &&
    hasTraffic(usageForKey(expanded))
  ) {
    requestUsageDetail("key", expanded);
  }
  if (state.setupOpen) renderOpenCodeSetup();
}

function keyMenuItems(key) {
  const revoked = Boolean(key.revokedAt);
  const active = isKeyActive(key);
  return [
    !revoked && { label: "Copy key", action: "copy-key", shortcut: "C" },
    active &&
      modelsUrlForKey(key) && {
        label: "Copy models URL",
        action: "copy-models-url",
        shortcut: "M",
      },
    !revoked && {
      label: state.revealedKeyIds.has(key.id) ? "Hide key" : "Show key",
      action: "toggle-key",
      shortcut: "S",
    },
    { label: "Edit", action: "edit-key", shortcut: "E" },
    !revoked && { label: "Rotate", action: "rotate-key", shortcut: "R" },
    active &&
      modelsUrlForKey(key) && {
        label: "Use with OpenCode",
        action: "open-setup",
        shortcut: "U",
      },
    "separator",
    revoked
      ? {
          label: "Delete",
          action: "delete-key",
          shortcut: "Del",
          danger: true,
        }
      : {
          label: "Revoke",
          action: "revoke-key",
          shortcut: "Del",
          danger: true,
        },
  ];
}

/* OpenCode setup */

// OpenCode v2 loads models in its background service, so the URL goes into
// that service's environment; the key is entered with /connect.
function setupSnippet(key, { maskKey: masked = false } = {}) {
  return [
    "# Terminal",
    `opencode service set env OPENCODE_MODELS_URL "${modelsUrlForKey(key)}"`,
    "opencode",
    "",
    "# Inside OpenCode",
    "/connect",
    "# provider: kleis",
    `# key: ${masked ? maskKey(key.key) : key.key}`,
  ].join("\n");
}

const setupKeys = () =>
  state.keys
    .filter((key) => isKeyActive(key) && modelsUrlForKey(key))
    .sort(
      (a, b) =>
        normalizeUsage(usageForKey(b.id)).requestCount -
        normalizeUsage(usageForKey(a.id)).requestCount
    );

const renderOpenCodeSetup = () =>
  renderWithMotion($("#panel-keys"), updateOpenCodeSetup);

function updateOpenCodeSetup() {
  const panel = $("#opencode-setup");
  $("#btn-opencode")?.setAttribute("aria-expanded", String(state.setupOpen));
  if (!panel) return;
  panel.hidden = !state.setupOpen;
  if (!state.setupOpen) {
    panel.innerHTML = "";
    return;
  }
  const keys = setupKeys();
  const key =
    keys.find((candidate) => candidate.id === state.setupKeyId) ?? keys[0];
  const options = keys
    .map(
      (candidate) =>
        `<option value="${candidate.id}"${candidate === key ? " selected" : ""}>${escapeHtml(keyName(candidate))}</option>`
    )
    .join("");
  const body = key
    ? `<pre class="snippet-block">${escapeHtml(setupSnippet(key, { maskKey: !state.revealedKeyIds.has(key.id) }))}</pre>
      <p class="setup-note">Then pick a model marked Kleis in <span class="mono">/models</span>. Needs OpenCode v2.</p>`
    : '<p class="setup-note">No active keys yet. Create one first.</p>';
  panel.innerHTML = `<div class="setup" data-flip="setup">
    <div class="setup-head">
      <span class="setup-title">Use with OpenCode</span>
      ${keys.length ? `<select id="setup-key" class="field-input" aria-label="Key">${options}</select>` : ""}
      <div class="right">
        ${key ? `<button class="link small" type="button" data-action="copy-setup" data-key-id="${key.id}">Copy commands</button>` : ""}
        <button class="link small" type="button" data-action="close-setup">Close</button>
      </div>
    </div>
    ${body}
  </div>`;
}

export {
  renderKeyAccess,
  keyAccessHtml,
  selectedProviderScopes,
  selectedAccountScopes,
  syncScopedAccountAvailability,
  renderKeys,
  keyMenuItems,
  setupSnippet,
  renderOpenCodeSetup,
};
