import { loadAccounts } from "./app-accounts.js";
import {
  $,
  $$,
  accountById,
  api,
  clearImportFields,
  clearPersistedToken,
  copyToClipboard,
  escapeHtml,
  invalidateSessionRequests,
  persistToken,
  readPersistedToken,
  runAction,
  setButtonBusy,
  state,
  toast,
} from "./app-core.js";
import { readLocation, switchToTab, syncWindowButtons } from "./app-input.js";
import { loadKeys } from "./app-keys.js";
import { playExit, renderWithMotion } from "./app-motion.js";
import { PROVIDERS, accountName, providerName } from "./app-render-shared.js";
import { loadDashboard } from "./app-usage.js";
import { renderAttention } from "./app-usage-render.js";

// A saved token opens the app at once; the check runs alongside the data
// requests. Only a rejected token ends the session (api() handles the 401);
// a restart, timeout or 5xx keeps the saved token.
async function restoreSession() {
  const saved = readPersistedToken();
  if (!saved) return;
  invalidateSessionRequests();
  state.token = saved;
  enterApp();
  await api("/admin/session").catch(() => undefined);
}

async function handleLogin() {
  const token = $("#login-token").value.trim();
  if (!token) {
    $("#login-error").textContent = "Token is required";
    return;
  }
  invalidateSessionRequests();
  const requestSeq = state.sessionRequestSeq;
  state.token = token;
  const btn = $("#login-btn");
  setButtonBusy(btn, true);
  $("#login-error").textContent = "";
  try {
    await api("/admin/session");
    if (requestSeq !== state.sessionRequestSeq) return;
    persistToken(token);
    enterApp();
  } catch (e) {
    if (requestSeq !== state.sessionRequestSeq) return;
    $("#login-error").textContent =
      e?.status === 401
        ? "Invalid admin token"
        : e?.status
          ? `Could not reach Kleis: ${e.message}`
          : e?.message || "Could not reach Kleis";
    clearPersistedToken();
    state.token = "";
  } finally {
    if (requestSeq === state.sessionRequestSeq) setButtonBusy(btn, false);
  }
}

function enterApp() {
  state.sessionActive = true;
  $("#login-token").value = "";
  const gate = $("#login-gate");
  if (!gate.hidden) playExit(gate);
  gate.hidden = true;
  $("#app").classList.add("visible");
  const { tab, windowMs, adding } = readLocation();
  state.windowMs = windowMs;
  syncWindowButtons();
  renderAttention();
  runAction(loadDashboard());
  runAction(loadAccounts());
  runAction(loadKeys());
  switchToTab(tab);
  if (adding) setSignIn({});
}

/* Adding and reauthorizing accounts */

// Pasted credentials belong to one provider, so they go when it changes or the
// panel closes.
function setSignIn(signIn) {
  const previous = state.signIn?.provider;
  state.signIn = signIn && {
    accountId: null,
    provider: "codex",
    mode: "browser",
    step: "choose",
    flow: null,
    error: "",
    ...signIn,
  };
  if (state.signIn?.provider !== previous) clearImportFields();
  renderAddAccount();
}

function restartSignIn(changes = {}) {
  const { accountId, provider, mode } = state.signIn;
  setSignIn({ accountId, provider, mode, ...changes });
}

function reauthorizeAccount(id) {
  const account = accountById(id);
  if (!account) return;
  switchToTab("accounts");
  if (state.signIn?.accountId !== id) {
    setSignIn({ accountId: id, provider: account.provider });
    // Codex first asks how to sign in; Claude has only one way.
    if (account.provider === "claude") runAction(startSignIn());
  }
  $("#add-account").scrollIntoView({ block: "nearest" });
}

async function startSignIn() {
  const { signIn } = state;
  const { accountId, provider, mode } = signIn;
  Object.assign(signIn, { step: "starting", error: "" });
  renderAddAccount();
  const options = {
    ...(provider === "codex" ? { mode } : {}),
    ...(accountId ? { replaceAccountId: accountId } : {}),
  };
  let result;
  try {
    const flow = await api(`/admin/accounts/${provider}/oauth/start`, {
      method: "POST",
      body: JSON.stringify({ options }),
    });
    result = { step: "ready", flow };
  } catch (error) {
    result = { step: "choose", error: error.message };
  }
  if (state.signIn !== signIn) return;
  Object.assign(signIn, result);
  renderAddAccount();
  ($("#oauth-code") ?? $("#sign-in .btn-primary")).focus();
}

async function completeSignIn() {
  const { signIn } = state;
  if (signIn.step !== "ready") return;
  const input = $("#oauth-code");
  const code = input?.value.trim();
  if (input && !code) {
    input.focus();
    return;
  }
  const button = $("#sign-in .btn-primary");
  const error = $("#sign-in .oauth-flow-error");
  signIn.step = "completing";
  setButtonBusy(button, true);
  renderWithMotion($("#panel-accounts"), () => {
    error.hidden = true;
  });
  try {
    await api(`/admin/accounts/${signIn.provider}/oauth/complete`, {
      method: "POST",
      body: JSON.stringify({ state: signIn.flow.state, code }),
    });
  } catch (e) {
    if (state.signIn !== signIn) return;
    signIn.step = "ready";
    setButtonBusy(button, false);
    renderWithMotion($("#panel-accounts"), () => {
      error.textContent = `${e.message}. If this code was already used or has expired, start over.`;
      error.hidden = false;
    });
    return;
  }
  if (state.signIn === signIn) {
    toast(signIn.accountId ? "Account reauthorized" : "Account added");
    setSignIn(null);
  }
  await loadAccounts();
}

const segButtonHtml = (attribute, value, label, on) =>
  `<button type="button" data-carry="${value}" role="radio" aria-checked="${on}" class="${on ? "on" : ""}" ${attribute}="${value}">${label}</button>`;

function signInHtml({ accountId, provider, mode, step, flow, error }) {
  const claudeNote = accountId
    ? "Use the same Claude account and organization as before; Kleis can't check this for you."
    : "Lasts one year. Kleis never refreshes Claude sign-ins; it asks you to reauthorize before the year is up.";
  const title = accountId
    ? ""
    : '<div class="setup-title">Sign in yourself</div>';
  const note =
    provider === "claude" ? `<p class="setup-note">${claudeNote}</p>` : "";
  if (step === "choose") {
    const modes =
      provider === "codex"
        ? `<div class="field"><div class="seg seg-full" role="radiogroup" aria-label="Sign in with">${segButtonHtml("data-mode", "browser", "Browser", mode === "browser")}${segButtonHtml("data-mode", "headless", "Device code", mode === "headless")}</div><p class="field-hint">Use a device code over SSH or on a remote machine.</p></div>`
        : "";
    return `<div class="sign-in-step" data-flip="choose:${provider}">${title}${note}${modes}${error ? `<p class="oauth-flow-error" role="alert" data-flip="error">${escapeHtml(error)}</p>` : ""}<button class="btn btn-primary btn-block" type="submit" data-flip="continue">Continue</button></div>`;
  }
  const url = escapeHtml(flow?.authorizationUrl);
  const loaded = flow ? "ready" : "loading";
  const device = flow ? flow.method === "auto" : mode === "headless";
  const link = flow
    ? `<a class="mono ellipsis" href="${url}" target="_blank" rel="noopener">${url}</a><button class="btn btn-ghost btn-sm" type="button" data-copy-url>Copy</button>`
    : '<span class="bone"></span>';
  const deviceCode = flow
    ? escapeHtml((flow.instructions || "").replace(/^Enter code:\s*/i, ""))
    : '<span class="bone"></span>';
  const second = device
    ? `<span class="field-label">2 \u00b7 Enter this code on that page</span><div class="device-code" data-flip="code:${loaded}">${deviceCode}</div>`
    : `<label class="field-label" for="oauth-code">2 \u00b7 Paste the code you get back</label><input id="oauth-code" class="field-input mono" type="text" placeholder="${provider === "codex" ? "Code or callback URL" : "Authorization code"}" autocomplete="off" spellcheck="false"${flow ? "" : " disabled"}>`;
  return `<div class="sign-in-step" data-flip="flow:${provider}">${title}${note}
    <div class="field"><span class="field-label">1 \u00b7 Open this link and approve</span><div class="input-row" data-flip="link:${loaded}">${link}</div></div>
    <div class="field">${second}</div>
    <p class="oauth-flow-error" role="alert" data-flip="error" hidden></p>
    <div class="flow-actions" data-flip="continue"><button class="btn btn-primary" type="submit"${flow ? "" : " disabled"}>${device ? "I\u2019ve approved it" : accountId ? "Reauthorize" : "Add account"}</button><button class="btn btn-ghost" type="button" data-restart>Start over</button></div></div>`;
}

function renderAddAccount() {
  renderWithMotion($("#panel-accounts"), updateAddAccount);
  // Cleared once the closing panel no longer needs it.
  if (!state.signIn) $("#sign-in").replaceChildren();
}

function updateAddAccount() {
  const { signIn } = state;
  $("#add-account").hidden = !signIn;
  $("#btn-add-account").setAttribute(
    "aria-expanded",
    String(Boolean(signIn && !signIn.accountId))
  );
  if (!signIn) return;
  const account = accountById(signIn.accountId);
  $("#add-account-title").textContent = account
    ? `Reauthorize ${accountName(account)}`
    : "Add account";
  for (const element of $$("[data-new-account], #add-account-provider"))
    element.hidden = Boolean(account);
  $("#add-account-provider").innerHTML = PROVIDERS.map((provider) =>
    segButtonHtml(
      "data-provider",
      provider,
      providerName(provider),
      provider === signIn.provider
    )
  ).join("");
  $("#import-refresh-field").hidden = signIn.provider === "claude";
  $("#sign-in").innerHTML = signInHtml(signIn);
}

$("#btn-add-account").addEventListener("click", () =>
  setSignIn(state.signIn && !state.signIn.accountId ? null : {})
);
$("#btn-close-add").addEventListener("click", () => {
  setSignIn(null);
  $("#btn-add-account").focus();
});
$("#add-account-provider").addEventListener("click", (event) => {
  const provider = event.target.closest("button")?.dataset.provider;
  if (provider && provider !== state.signIn.provider)
    restartSignIn({ provider });
});
$("#sign-in").addEventListener("submit", (event) => {
  event.preventDefault();
  runAction(state.signIn.step === "choose" ? startSignIn() : completeSignIn());
});
$("#sign-in").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  if (button.dataset.mode) restartSignIn({ mode: button.dataset.mode });
  else if ("restart" in button.dataset) restartSignIn();
  else if ("copyUrl" in button.dataset)
    runAction(copyToClipboard(state.signIn.flow.authorizationUrl, button));
});

export {
  restoreSession,
  handleLogin,
  reauthorizeAccount,
  setSignIn,
  renderAddAccount,
};
