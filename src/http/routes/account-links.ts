import { Hono } from "hono";
import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";

import { db } from "../../db";
import type { AccountLinkPurpose } from "../../db/repositories/account-links";
import {
  AccountLinkError,
  completeAccountLink,
  startAccountLink,
  viewAccountLink,
  type AccountLinkTarget,
  type AccountLinkView,
} from "../../domain/providers/account-links";

const MAX_CODE_LENGTH = 4096;

const STYLES = `
@font-face{font-family:"Geist";font-weight:400 600;font-display:optional;src:url("/admin/fonts/geist-latin.v1.woff2") format("woff2")}
@font-face{font-family:"Geist Mono";font-weight:400 500;font-display:optional;src:url("/admin/fonts/geist-mono-latin.v1.woff2") format("woff2")}
:root{color-scheme:dark;--page:#0a0a0b;--surface:#141416;--line:#222225;--line-strong:#2e2e32;--line-focus:#48484e;--text:#e6e4df;--muted:#86857f;--accent:#d4a24e;--accent-hover:#c39345;--ok:#7fb069;--err:#e5534b}
*{margin:0;padding:0;box-sizing:border-box}
body{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;font:13px/20px "Geist",ui-sans-serif,sans-serif;color:var(--text);background:var(--page);-webkit-font-smoothing:antialiased}
main{width:min(400px,100%);animation:panel-in 220ms cubic-bezier(0.2,0.8,0.2,1)}
.logo{display:flex;gap:10px;align-items:center;font-size:16px;font-weight:500;letter-spacing:-0.01em}
.logo img{border-radius:22.5%;box-shadow:0 0 0 1px rgba(255,255,255,0.08)}
.sub{margin:2px 0 24px;color:var(--muted)}
.account{display:flex;justify-content:space-between;gap:12px;padding:10px 12px;margin-bottom:20px;border:1px solid var(--line);border-radius:8px;background:var(--surface)}
.account span:first-child{color:var(--muted)}
.account span:last-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
p{margin-bottom:16px;color:var(--muted)}
p strong{color:var(--text);font-weight:500}
.step{margin-bottom:8px;color:var(--text)}
.msg{padding:10px 12px;margin-bottom:16px;border-radius:8px;border:1px solid var(--line)}
.msg.err{color:var(--err);border-color:rgba(229,83,75,0.35)}
.msg.ok{color:var(--ok);border-color:rgba(127,176,105,0.35)}
form{display:flex;gap:8px;margin-bottom:12px}
input{flex:1;min-width:0;height:32px;padding:0 10px;font:13px "Geist Mono",ui-monospace,monospace;color:inherit;background:transparent;border:1px solid var(--line-strong);border-radius:6px;outline:none}
input:focus{border-color:var(--line-focus)}
input::placeholder{color:var(--muted)}
.btn{display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 12px;font:inherit;font-weight:500;line-height:1;white-space:nowrap;text-decoration:none;color:var(--page);background:var(--accent);border:1px solid var(--accent);border-radius:6px;cursor:pointer}
.btn:hover{background:var(--accent-hover);border-color:var(--accent-hover)}
.btn.ghost{font-weight:400;color:var(--muted);background:transparent;border-color:transparent;padding:0}
.btn.ghost:hover{color:var(--text)}
.open{margin-bottom:20px}
.code{padding:12px;margin-bottom:20px;font:500 20px/28px "Geist Mono",ui-monospace,monospace;letter-spacing:0.08em;text-align:center;border:1px solid var(--line-strong);border-radius:8px;user-select:all}
p a{color:var(--text)}
input,.btn{transition:color 120ms ease,background-color 120ms ease,border-color 120ms ease,transform 80ms ease}
.btn:active{transform:scale(0.97)}
.btn.is-busy{position:relative;color:transparent}
.btn.is-busy::after{content:"";position:absolute;inset:0;width:12px;height:12px;margin:auto;border:1.5px solid var(--page);border-top-color:transparent;border-radius:50%;animation:spin 700ms linear infinite}
.btn.ghost.is-busy::after{border-color:var(--muted);border-top-color:transparent}
.waiting::before{content:"";display:inline-block;width:6px;height:6px;margin:0 8px 2px 0;background:currentColor;border-radius:50%;animation:pulse 1.2s ease-in-out infinite}
@keyframes panel-in{from{opacity:0;transform:translateY(4px)}}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes pulse{50%{opacity:0.25}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:1ms!important;animation-iteration-count:1!important;transition-duration:1ms!important}}
`;

// Shows the pressed button as busy until the next page arrives, and clears it
// when the browser brings this page back from its cache.
const BUSY_SCRIPT = `
document.addEventListener("submit", (event) => {
  event.submitter?.classList.add("is-busy");
});
addEventListener("pageshow", () => {
  document.querySelector(".is-busy")?.classList.remove("is-busy");
});
`;

// Reloads the page once the sign-in it shows has moved on.
const WATCH_SCRIPT = `
const shown = document.currentScript.dataset.status;
const check = async () => {
  try {
    const response = await fetch(location.pathname + "/status");
    const { status } = await response.json();
    if (status && status !== shown) location.reload();
  } catch {}
};
setInterval(check, 3000);
document.addEventListener("visibilitychange", check);
`;

const cspHash = (content: string): string =>
  `'sha256-${new Bun.CryptoHasher("sha256").update(content).digest("base64")}'`;

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": `default-src 'none'; style-src ${cspHash(STYLES)}; script-src ${cspHash(WATCH_SCRIPT)} ${cspHash(BUSY_SCRIPT)}; connect-src 'self'; font-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
} as const;

const PROVIDER_NAMES = { claude: "Claude", codex: "Codex" } as const;
const PURPOSE_NAMES = {
  reauth: "Reauthorize",
  connect: "Connect",
} as const;

type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

const page = (
  purpose: AccountLinkPurpose,
  body: Html,
  target?: AccountLinkTarget
) => html`<!doctype html>
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="robots" content="noindex, nofollow" />
      <title>${PURPOSE_NAMES[purpose]} account · Kleis</title>
      <link rel="icon" href="/admin/icons/favicon.svg" type="image/svg+xml" />
      ${raw(`<style>${STYLES}</style>`)}
    </head>
    <body>
      <main>
        <div class="logo">
          <img src="/admin/icons/favicon.svg" width="28" height="28" alt="" />
          kleis
        </div>
        <div class="sub">
          ${PURPOSE_NAMES[purpose]}
          ${target ? `${PROVIDER_NAMES[target.provider]} account` : "account"}
        </div>
        ${
          target
            ? html`<div class="account">
              <span>${PROVIDER_NAMES[target.provider]}</span
              ><span>${target.label ?? "Account"}</span>
            </div>`
            : ""
        }
        ${body}
      </main>
      ${raw(`<script>${BUSY_SCRIPT}</script>`)}
    </body>
  </html>`;

const startForm = (path: string, label: string) =>
  html`<form method="post" action="${path}/start">
    <button class="btn" type="submit">${label}</button>
  </form>`;

const startIntro = ({ purpose, provider }: AccountLinkTarget): Html => {
  if (purpose === "reauth") {
    return html`<p>
      Sign this account in again so Kleis can keep using it. The sign-in
      lasts <strong>one year</strong>. Use the same Claude account and
      organization it uses now.
    </p>`;
  }
  return provider === "claude"
    ? html`<p>
        Sign in to let this Kleis use your Claude account. The sign-in lasts
        <strong>one year</strong>. Only continue if you know who sent you this
        link.
      </p>`
    : html`<p>
          Sign in to let this Kleis use your ChatGPT account for Codex. Only
          continue if you know who sent you this link.
        </p>
        <p>
          First turn on <strong>device code sign-in for Codex</strong> in
          ChatGPT, under
          <a
            href="https://chatgpt.com/settings/security"
            target="_blank"
            rel="noopener noreferrer"
            >Settings, Security</a
          >. In a workspace, its admin turns it on.
        </p>`;
};

const errorMessage = (message: string) =>
  html`<div class="msg err" role="alert">${message}</div>`;

const startPage = (path: string, view: AccountLinkView) => {
  const again = view.lastError !== null;
  const noun = view.provider === "claude" ? "sign-in link" : "code";
  return page(
    view.purpose,
    html`${view.lastError === null ? "" : errorMessage(view.lastError)}
      ${startIntro(view)}
      ${startForm(path, again ? `Get a new ${noun}` : `Get ${noun}`)}`,
    view
  );
};

const signInPage = (
  path: string,
  target: AccountLinkTarget,
  authorizationUrl: string
) =>
  page(
    target.purpose,
    html`<p class="step">1. Sign in to Claude</p>
      <p>${
        target.purpose === "reauth"
          ? "Use the same Claude account and organization as before."
          : "Use the Claude account and organization you want to connect."
      }</p>
      <div class="open">
        <a
          class="btn"
          href="${authorizationUrl}"
          target="_blank"
          rel="noopener noreferrer"
          >Open Claude sign-in</a
        >
      </div>
      <p class="step">2. Paste the code Claude shows you</p>
      <form method="post" action="${path}/complete">
        <input
          name="code"
          type="text"
          required
          maxlength="${MAX_CODE_LENGTH}"
          placeholder="Authorization code"
          aria-label="Authorization code"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
        />
        <button class="btn" type="submit">Finish</button>
      </form>
      <form method="post" action="${path}/start">
        <button class="btn ghost" type="submit">Start over</button>
      </form>`,
    target
  );

const watchStatus = (status: AccountLinkView["status"]) =>
  raw(`<noscript><meta http-equiv="refresh" content="5" /></noscript>
    <script data-status="${status}">${WATCH_SCRIPT}</script>`);

const deviceCodePage = (
  view: AccountLinkView,
  device: NonNullable<AccountLinkView["device"]>
) =>
  page(
    view.purpose,
    html`<p class="step">1. Copy this code</p>
      <div class="code">${device.userCode}</div>
      <p class="step">2. Enter it on OpenAI's page and approve</p>
      <div class="open">
        <a
          class="btn"
          href="${device.verificationUrl}"
          target="_blank"
          rel="noopener noreferrer"
          >Open OpenAI sign-in</a
        >
      </div>
      <p class="waiting" role="status">
        Waiting for you to approve. This page updates by itself, and the code
        works for 15 minutes.
      </p>
      ${watchStatus(view.status)}`,
    view
  );

const workingPage = (view: AccountLinkView) =>
  page(
    view.purpose,
    html`<p class="waiting" role="status">One moment…</p>
      ${watchStatus(view.status)}`,
    view
  );

const errorPage = (
  path: string,
  target: AccountLinkTarget,
  error: AccountLinkError
) =>
  page(
    target.purpose,
    html`${errorMessage(error.message)}
      <p>This link still works.</p>
      ${startForm(path, "Get a new sign-in link")}`,
    target
  );

const successPage = (target: AccountLinkTarget) =>
  page(
    target.purpose,
    html`<div class="msg ok" role="status">${
      target.purpose === "reauth"
        ? "Done. The account is signed in again."
        : "Done. The account is connected."
    }</div>
      <p>${
        target.provider === "claude" ? "It stays signed in for one year. " : ""
      }You can close this page.</p>`,
    target
  );

const invalidPage = (
  purpose: AccountLinkPurpose,
  message = "This link is no longer valid."
) =>
  page(
    purpose,
    html`${errorMessage(message)}
      <p>Ask the Kleis admin for a new link.</p>`
  );

const viewPage = (path: string, view: AccountLinkView) => {
  if (view.status === "done") {
    return successPage(view);
  }
  if (view.device) {
    return deviceCodePage(view, view.device);
  }
  return view.status === "working" ? workingPage(view) : startPage(path, view);
};

const linkRoutes = (purpose: AccountLinkPurpose) =>
  new Hono()
    .use("*", async (context, next) => {
      await next();
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        context.res.headers.set(name, value);
      }
    })
    .get("/:token", async (context) => {
      const { token } = context.req.param();
      const view = await viewAccountLink(db, purpose, token, Date.now());
      return view
        ? context.html(viewPage(`/${purpose}/${token}`, view))
        : context.html(invalidPage(purpose), 404);
    })
    .get("/:token/status", async (context) => {
      const { token } = context.req.param();
      const view = await viewAccountLink(db, purpose, token, Date.now());
      return view
        ? context.json({ status: view.status })
        : context.json({ status: "invalid" }, 404);
    })
    .post("/:token/start", async (context) => {
      const { token } = context.req.param();
      const path = `/${purpose}/${token}`;
      try {
        const { authorizationUrl, ...target } = await startAccountLink(
          db,
          purpose,
          token,
          Date.now()
        );
        return authorizationUrl === null
          ? context.redirect(path, 303)
          : await context.html(signInPage(path, target, authorizationUrl));
      } catch (error) {
        if (!(error instanceof AccountLinkError)) {
          throw error;
        }
        const target = error.linkUsable
          ? await viewAccountLink(db, purpose, token, Date.now())
          : null;
        return target
          ? context.html(errorPage(path, target, error), 409)
          : context.html(invalidPage(purpose, error.message), 404);
      }
    })
    .post("/:token/complete", async (context) => {
      const { token } = context.req.param();
      const path = `/${purpose}/${token}`;
      const body = await context.req.parseBody();
      const code = typeof body.code === "string" ? body.code.trim() : "";
      const target = await viewAccountLink(db, purpose, token, Date.now());
      if (!target || target.status === "done") {
        return context.html(invalidPage(purpose), 404);
      }
      if (!code || code.length > MAX_CODE_LENGTH) {
        return context.html(
          errorPage(
            path,
            target,
            new AccountLinkError("Paste the code Claude showed you.", true)
          ),
          400
        );
      }
      try {
        return await context.html(
          successPage(
            await completeAccountLink(db, purpose, token, code, Date.now())
          )
        );
      } catch (error) {
        if (!(error instanceof AccountLinkError)) {
          throw error;
        }
        return error.linkUsable
          ? context.html(errorPage(path, target, error), 400)
          : context.html(invalidPage(purpose, error.message), 410);
      }
    });

export const accountLinkRoutes = new Hono()
  .route("/reauth", linkRoutes("reauth"))
  .route("/connect", linkRoutes("connect"));
