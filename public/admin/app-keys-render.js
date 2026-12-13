import {
  isAccountVisible,
  isFreeTierAccount,
} from "./app-account-visibility.js";
import {
  $,
  $$,
  accountById,
  checkedValues,
  escapeHtml,
  isKeyActive,
  modelsUrlForKey,
  mutationAttributes,
  state,
  syncMutationControls,
  usageForKey,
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
  keyName,
  maskKey,
  normalizeUsage,
  providerLabel,
  providerName,
  relativeTime,
  renderPreservingForm,
  renderWithMotion,
  requestsCellHtml,
  shortDate,
  shortId,
  untilText,
  tokensFact,
  usageFact,
  usageWindowLabel,
} from "./app-render-shared.js";
import { requestUsageDetail } from "./app-usage.js";
import { usageSlotHtml } from "./app-usage-render.js";

const keyPrefix = (mode) => (mode === "create" ? "key-" : "edit-key-");

function accountChoice(account, checked) {
  const tags = [
    account.isPrimary && "Primary",
    isFreeTierAccount(account) && "Free",
    account.enabled === false && "Disabled",
  ].filter(Boolean);
  return `<label class="scope-check"><input type="checkbox" name="accountScopes" value="${escapeHtml(account.id)}"${checked ? " checked" : ""}><span>${escapeHtml(accountLabel(account))}${tags.length ? ` <span class="tag">${tags.join(" · ")}</span>` : ""}</span></label>`;
}

function keyAccessHtml(prefix, formId, key) {
  const allowed = key?.providerScopes?.length
    ? new Set(key.providerScopes)
    : null;
  const selectedIds = new Set(key?.accountScopes || []);
  const current = $(`#${prefix}account-scopes`);
  // Hidden free-tier pins need a checkbox for form restoration, even when switched off.
  const keepIds = new Set(selectedIds);
  if (current?.closest("[data-form]")?.dataset.form === formId) {
    const pins = current.querySelectorAll('[name="accountScopes"]:checked');
    for (const pin of pins) keepIds.add(pin.value);
  }
  const unavailableIds = [...keepIds].filter((id) => !accountById(id));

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
    const name = providerLabel(provider);
    const options = accounts
      .map((account) => accountChoice(account, selectedIds.has(account.id)))
      .join("");
    return `<div class="access-row" data-has-accounts="${connected.length > 0}">
        <label class="access-provider"><input type="checkbox" role="switch" class="toggle" name="providerScopes" value="${provider}"${on ? " checked" : ""}><span>${name}</span></label>
        <fieldset class="access-accounts" aria-label="${name} accounts">${options}</fieldset>
        <span class="access-note" aria-live="polite"></span>
      </div>`;
  }).join("");
  const preserved = unavailableIds
    .map(
      (id) =>
        `<label class="scope-check"><input type="checkbox" name="accountScopes" value="${escapeHtml(id)}" checked> Keep the pin to ${escapeHtml(shortId(id))}, which is not in the loaded account list</label>`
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
  const on = checkedValues(`#${keyPrefix(mode)}account-scopes .toggle`);
  return on.length === PROVIDERS.length ? null : on;
}

function selectedAccountScopes(mode) {
  return checkedValues(
    `#${keyPrefix(mode)}account-scopes [name="accountScopes"]:enabled`
  );
}

function syncScopedAccountAvailability(access) {
  for (const row of access.querySelectorAll(".access-row")) {
    const on = row.querySelector(".toggle").checked;
    const accounts = row.querySelector("fieldset");
    accounts.disabled = !on;
    const pins = [...accounts.querySelectorAll(":checked")];
    const disabled = pins.filter(
      (pin) => accountById(pin.value)?.enabled === false
    );
    const note = row.querySelector(".access-note");
    const empty = row.dataset.hasAccounts === "false";
    note.classList.toggle("warn", on && (empty || disabled.length > 0));
    if (!on) note.textContent = "No access";
    else if (empty) note.textContent = "No account connected";
    else if (disabled.length)
      note.textContent = `${disabled.length} of ${pins.length} disabled`;
    else note.textContent = pins.length ? `${pins.length} pinned` : "Automatic";
  }
}

function keyFormHtml(mode, key = null) {
  const create = mode === "create";
  const prefix = keyPrefix(mode);
  const formId = create ? "create-key" : `edit-key:${key.id}`;
  const rows = [
    formRow(
      "Label",
      "Shown in lists and usage.",
      `<input id="${prefix}label" class="field-input" type="text" maxlength="120" placeholder="my-laptop" autocomplete="off" value="${escapeHtml(key?.label || "")}">`,
      `${prefix}label`
    ),
    formRow(
      "Access",
      "Pin one or more accounts per provider, or leave all unchecked for automatic routing. Switch a provider off to block it.",
      `<div id="${prefix}account-scopes" class="access">${keyAccessHtml(prefix, formId, key)}</div>`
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
  return `<div class="${create ? "create-form" : "detail"} inline-form" data-form="${formId}"${key ? ` data-detail-for="${key.id}"` : ""}>
    ${create ? '<div class="form-title">New API key</div>' : ""}
    <div class="form-rows">${rows.join("")}</div>
    ${formFoot(submit, create ? "cancel-create-key" : "cancel-edit-key")}
  </div>`;
}

function keyAccess(key, { named = false } = {}) {
  const pinned = (key.accountScopes || []).map(accountById);
  const unavailable = pinned.filter((account) => !account).length;
  const providers = key.providerScopes?.length
    ? PROVIDERS.filter((provider) => key.providerScopes.includes(provider))
    : PROVIDERS;
  const restricted = providers.length < PROVIDERS.length;
  const routes = providers.map((provider) => {
    const accounts = pinned.filter((account) => account?.provider === provider);
    let via = unavailable ? "" : "(automatic)";
    if (!named && accounts.length > 1) via = `via ${accounts.length} accounts`;
    else if (accounts.length)
      via = `via ${accounts.map(accountName).join(", ")}`;
    return {
      provider: `${providerName(provider)}${!named && restricted ? " only" : ""}`,
      via,
    };
  });
  return {
    label: restricted
      ? `${providers.map(providerName).join(", ")} only`
      : "All providers",
    routes: named || restricted || pinned.length ? routes : [],
    unavailable: unavailable
      ? `${unavailable} unavailable pin${unavailable === 1 ? "" : "s"}`
      : "",
  };
}

const modelCountText = (key) =>
  key.modelScopes?.length
    ? `${key.modelScopes.length} model${key.modelScopes.length === 1 ? "" : "s"}`
    : "";

function keyScopeHtml(key, access) {
  const providers = access.routes.length
    ? access.routes
        .map(
          (part) =>
            `${escapeHtml(part.provider)} <span class="muted">${escapeHtml(part.via)}</span>`
        )
        .join('<span class="muted"> \u00b7 </span>')
    : access.label;
  const models = modelCountText(key);
  return [
    providers,
    access.unavailable && `<span class="warn">${access.unavailable}</span>`,
    models &&
      `<span class="muted" title="${escapeHtml(key.modelScopes.join(", "))}">${models}</span>`,
  ]
    .filter(Boolean)
    .join('<span class="muted"> \u00b7 </span>');
}

function keyScopeText(key, access) {
  return [
    access.routes.length
      ? access.routes
          .map((part) => `${part.provider} ${part.via}`.trim())
          .join(" \u00b7 ")
      : access.label,
    access.unavailable,
    modelCountText(key),
  ]
    .filter(Boolean)
    .join(" \u00b7 ");
}

function keyMatches(key, filter) {
  return [
    key.label,
    key.key,
    key.id,
    ...(key.providerScopes || []),
    ...(key.modelScopes || []),
  ].some((value) => value && String(value).toLowerCase().includes(filter));
}

function keyFacts(key) {
  const access = keyAccess(key, { named: true });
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
    usageFact(usageForKey(key.id), state.keyUsageWindowMs),
    tokensFact(usageForKey(key.id)),
    fact("Access", escapeHtml(access.label), [
      ...access.routes.map(
        (route) =>
          `<span class="key-route">${escapeHtml(route.provider)} ${escapeHtml(route.via)}</span>`
      ),
      access.unavailable,
      key.modelScopes?.length
        ? `<span title="${escapeHtml(key.modelScopes.join(", "))}">${escapeHtml(key.modelScopes.join(", "))}</span>`
        : "",
    ]),
    expiry,
    fact("Created", key.createdAt ? shortDate(key.createdAt) : "\u2014", [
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
    ? `<div class="key-line"><code>${escapeHtml(key.key)}</code>${button("Copy", "copy-key")}${button("Hide", "toggle-key")}</div>`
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
  const entering = state.enteringDetail === `key:${key.id}` ? " entering" : "";
  return `<div class="detail${entering}" data-detail-for="${key.id}" data-flip="detail:${key.id}">
    ${keyLine}
    <div class="facts">${keyFacts(key)}</div>
    ${hasTraffic(usageForKey(key.id)) ? `<div class="usage-slot usage-grid" data-usage-for="key:${key.id}">${usageSlotHtml("key", key.id)}</div>` : ""}
    <div class="actions">${actions.join("")}<div class="right"><span>Collapse <span class="kbd">esc</span></span></div></div>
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
  const access = keyAccess(key);
  const cursor = state.cursorKeyId === key.id ? " cursor" : "";

  return `<div class="row t-key${open ? " open" : ""}${active || open ? "" : " dim"}${revoked ? " revoked" : ""}${cursor}" data-key-id="${key.id}" data-flip="key:${key.id}" tabindex="0" role="button" aria-expanded="${open}">
    <span class="name"><span class="dot ${dot}"></span><span class="ellipsis">${escapeHtml(name)}</span>${tag ? `<span class="tag${expiringSoon ? " warn" : ""}">${escapeHtml(tag)}</span>` : ""}</span>
    <span class="key-mask mono muted ellipsis d">${escapeHtml(maskKey(key.key))}</span>
    <span class="ellipsis d">${keyScopeHtml(key, access)}</span>
    <span class="num">${revoked && !metrics.requestCount ? '<span class="muted">\u2014</span>' : requestsCellHtml(usage)}</span>
    <span class="num muted d">${escapeHtml(lastUsed)}</span>
    <button class="more" type="button" data-menu="key" data-key-id="${key.id}" aria-label="Actions for ${escapeHtml(name)}" aria-haspopup="menu" aria-expanded="false">${icon("more")}</button>
    <span class="l2"><span class="key-mask">${escapeHtml(maskKey(key.key))}</span> \u00b7 ${escapeHtml([keyScopeText(key, access), metrics.lastRequestAt ? lastUsed : ""].filter(Boolean).join(" \u00b7 "))}</span>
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
  const matches = keys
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
      : '<div class="empty-state"><p>No API keys yet.</p><button class="btn btn-primary btn-sm" type="button" data-action="open-create-key">Create a key</button></div>';
  } else if (matches.length) {
    body =
      listed.length || open
        ? `<div class="row thead t-key"><span>Label</span><span class="d">Key</span><span class="d">Access</span><span class="num">Requests ${escapeHtml(usageWindowLabel(state.keyUsageWindowMs))}</span><span class="num d">Last used</span><span></span></div><div class="group-rows">${listed.map(keyRowHtml).join("")}</div>`
        : "";
    if (revoked.length) {
      body += `<section class="revoked-group" aria-label="Revoked keys">
        ${disclosureHeadingHtml({ id: "revoked", label: "Revoked", count: revoked.length, open, cursor: state.cursorKeyId, action: "toggle-revoked" })}
        <div id="revoked-rows" class="group-rows"${open ? "" : " hidden"}>${open ? revoked.map(keyRowHtml).join("") : ""}</div>
      </section>`;
    }
  } else {
    body = `<div class="empty-state"><p>No keys match \u201c${escapeHtml(state.keyFilter.trim())}\u201d.</p><button class="link small" type="button" data-action="clear-filter">Clear filter</button></div>`;
  }

  const list = $("#keys-list");
  renderWithMotion(
    list,
    () => renderPreservingForm(list, `${createForm}${body}`),
    {
      anchor: state.motionAnchor,
    }
  );
  syncMutationControls();
  for (const access of $$("#keys-list .access"))
    syncScopedAccountAvailability(access);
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

function renderOpenCodeSetup() {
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
  panel.innerHTML = `<div class="setup">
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
  selectedProviderScopes,
  selectedAccountScopes,
  syncScopedAccountAvailability,
  renderKeys,
  keyMenuItems,
  setupSnippet,
  renderOpenCodeSetup,
};
