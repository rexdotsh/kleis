import {
  $,
  $$,
  accountById,
  escapeHtml,
  keyById,
  mutation,
  mutationAttributes,
  runAction,
  sessionRequest,
  setButtonBusy,
  state,
  toast,
} from "./app-core.js";
import {
  PROVIDERS,
  SKELETON_HTML,
  accountLabel,
  formatCompact,
  providerName,
  relativeTime,
  shortId,
} from "./app-render-shared.js";

const settingsRows = [
  ["pooling", "Pooling", "Place new chats by quota and reset time."],
  [
    "forcePrimary",
    "Force primary",
    "Use the primary for new chats if the key allows it. Wait at the quota limit.",
  ],
  [
    "failover",
    "Failover",
    "Retry only confirmed quota 429s on another account, except for forced-primary requests.",
  ],
];

function settingsHtml(settings) {
  const headings = PROVIDERS.map(
    (provider) => `<span class="muted small">${providerName(provider)}</span>`
  );
  const rows = settingsRows.map(([field, label, hint]) => {
    const buttons = PROVIDERS.map((provider) => {
      if (field === "failover" && provider === "codex")
        return '<span class="muted">—</span>';
      return `<button type="button" class="switch" role="switch" aria-label="${providerName(provider)} ${label}" aria-checked="${settings[provider][field]}" data-provider="${provider}" data-field="${field}"></button>`;
    });
    return `<div class="row t-setting"><div>${label}<p class="muted small">${hint}</p></div>${buttons.join("")}</div>`;
  });
  return `<div class="group t-setting"><h2>Routing</h2>${headings.join("")}</div>${rows.join("")}`;
}

const routingSettings = mutation(
  "routing-settings",
  async (request, button) => {
    const panel = $("#routing-settings");
    panel.inert = true;
    try {
      if (button) {
        const { provider, field } = button.dataset;
        const { settings } = await request(
          `/admin/routing/settings/${provider}`,
          {
            method: "PATCH",
            body: JSON.stringify({ [field]: button.ariaChecked !== "true" }),
          }
        );
        button.ariaChecked = String(settings[field]);
      } else {
        const { settings } = await request("/admin/routing/settings");
        panel.innerHTML = settingsHtml(settings);
      }
    } catch (error) {
      if (request.isCurrent() && !button)
        panel.innerHTML =
          '<p class="list-note err">Could not load settings. Refresh to retry.</p>';
      throw error;
    } finally {
      if (request.isCurrent()) panel.inert = false;
    }
  },
  () => null
);

const account = (id) => accountLabel(accountById(id) ?? { id });
const clients = {
  opencode: "OpenCode",
  "claude-code": "Claude Code",
  codex: "Codex",
  pi: "pi",
  unknown: "Other",
};

function routingRow(row, moves, filter) {
  const id = moves ? row.bindingId : row.id;
  const key = keyById(row.apiKeyId)?.label || shortId(row.apiKeyId);
  const provider = providerName(row.provider);
  const detail = moves ? row.cause.replaceAll("_", " ") : clients[row.client];
  const path = moves
    ? [account(row.fromAccountId), account(row.toAccountId)]
    : [account(row.providerAccountId)];
  if (
    filter &&
    ![id, key, ...path, provider, detail]
      .join(" ")
      .toLowerCase()
      .includes(filter)
  )
    return "";

  const short = escapeHtml(id.slice(0, 8));
  const canMove = !moves && row.targetAccountIds.length > 0;
  const action = canMove
    ? `<button type="button" class="btn btn-sm" aria-label="Move ${short}" data-binding="${escapeHtml(id)}" ${mutationAttributes("move-binding", id)}>Move</button>`
    : "";
  return `<tr class="row t-route">
    <td class="name">${path.map((label) => `<span class="ellipsis" title="${escapeHtml(label)}">${escapeHtml(label)}</span>`).join(" → ")}</td>
    <td class="route-meta ellipsis muted small">${escapeHtml(provider)} · <span class="mono">${short}</span> · ${escapeHtml(detail)}<span class="l2"> · ${escapeHtml(key)}</span></td>
    <td class="ellipsis d">${escapeHtml(key)}</td>
    <td class="num d">${formatCompact(row.contextTokens)}</td>
    <td class="num muted small">${escapeHtml(relativeTime(moves ? row.at : row.lastSeenAt))}</td>
    ${moves ? "" : `<td class="num">${action}</td>`}
  </tr>`;
}

export function renderRoutingList() {
  if (!state.routing) return;
  const view = $("#routing-view .active").value;
  const moves = view === "moves";
  const filter = state.routingFilter.trim().toLowerCase();
  const rows = state.routing[view]
    .map((row) => routingRow(row, moves, filter))
    .filter(Boolean);
  $("#routing-count").textContent = filter
    ? `${rows.length} of ${state.routing[view].length} recent`
    : `${rows.length} recent`;
  const list = $("#routing-list");
  list.classList.toggle("moves", moves);
  list.innerHTML = rows.length
    ? `<table aria-label="${moves ? "Moves" : "Bindings"}">
    <thead><tr class="row thead t-route">
      <th scope="col">${moves ? "From → To" : "Account"}</th>
      <th scope="col">${moves ? "Conversation · Reason" : "Conversation · Client"}</th>
      <th scope="col" class="d">Key</th>
      <th scope="col" class="num d">Context</th>
      <th scope="col" class="num">${moves ? "Moved" : "Last seen"}</th>
      ${moves ? "" : '<th scope="col" class="num">Action</th>'}
    </tr></thead>
    <tbody>${rows.join("")}</tbody>
  </table>`
    : `<p class="empty-state">${filter ? "No matches" : `No ${view} yet`}</p>`;
}

let listSequence = 0;
async function loadBindings() {
  const request = sessionRequest();
  const sequence = ++listSequence;
  const list = $("#routing-list");
  const refresh = $("#btn-refresh-routing");
  setButtonBusy(refresh, true);
  if (!state.routing) list.innerHTML = SKELETON_HTML;
  try {
    const data = await request("/admin/routing");
    if (sequence !== listSequence) return;
    state.routing = data;
    renderRoutingList();
  } catch (error) {
    if (sequence !== listSequence || !request.isCurrent()) return;
    state.routing = null;
    $("#routing-count").textContent = "";
    list.innerHTML = `<p class="empty-state err">${escapeHtml(error.message)}. Refresh to retry.</p>`;
  } finally {
    if (sequence === listSequence && request.isCurrent())
      setButtonBusy(refresh, false);
  }
}

export function loadRouting() {
  return Promise.all([routingSettings(), loadBindings()]);
}

const moveBinding = mutation("move-binding", async (request, id) => {
  const binding = state.routing.bindings.find((row) => row.id === id);
  const options = binding.targetAccountIds.map(
    (to) =>
      `<option value="${escapeHtml(to)}">${escapeHtml(account(to))}</option>`
  );
  const confirmed = await request.confirm(
    "Move conversation?",
    `${id.slice(0, 8)} is on ${account(binding.providerAccountId)}. The next turn may need to rebuild the cache.`,
    "Move now",
    {
      extrasHtml: `<label class="confirm-notes">Destination account<select id="move-target" class="field-input">${options.join("")}</select></label>`,
    }
  );
  if (!confirmed) return;
  const to = $("#move-target").value;
  try {
    await request(`/admin/routing/bindings/${encodeURIComponent(id)}/move`, {
      method: "POST",
      body: JSON.stringify({ to, expectedVersion: binding.version }),
    });
    toast("Conversation moved");
  } catch (error) {
    if (!request.isCurrent()) return;
    const message = {
      409: "Binding changed. Check the latest account before moving.",
      503: "Move unconfirmed. Check the account before trying again.",
    }[error.status];
    toast(message || error.message, "error");
  }
  await loadBindings();
});

$("#routing-settings").addEventListener("click", (event) => {
  const button = event.target.closest(".switch");
  if (button) runAction(routingSettings(button));
});
$("#routing-view").addEventListener("click", (event) => {
  const selected = event.target.closest("button");
  if (!selected) return;
  for (const button of $$("#routing-view button")) {
    button.classList.toggle("active", button === selected);
    button.ariaPressed = String(button === selected);
  }
  renderRoutingList();
});
$("#routing-list").addEventListener("click", (event) => {
  const button = event.target.closest("[data-binding]");
  if (button) runAction(moveBinding(button.dataset.binding));
});
