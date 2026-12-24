import { escapeHtml, mutationAttributes } from "./app-core.js";
import {
  DAY_MS,
  accountName,
  accountWindows,
  claudeWindowLabel,
  hasReset,
  isWindowFull,
  kbd,
  limitSeverity,
  needsReauthorization,
  quotaTimestamp,
  resetCountdown,
  shortDate,
  untilText,
} from "./app-render-shared.js";

const EXPIRING_SOON_MS = 3 * DAY_MS;
// A limit this close to resetting by itself isn't worth a saved reset.
const WORTH_WAITING_MS = 30 * 60_000;
const CLAUDE_USAGE_URL = "https://claude.ai/settings/usage";

const countText = (count) => `${count} reset${count === 1 ? "" : "s"}`;
const durationText = (at) => resetCountdown(at).replace(/^in /, "");
const expiryText = (at) =>
  at - Date.now() < EXPIRING_SOON_MS ? untilText(at) : shortDate(at);

const canUseReset = (account) => Boolean(account?.resets?.offer);

// A window whose reset time has passed is empty, whatever it last showed.
const currentWindows = (account) =>
  accountWindows(account).map((window) =>
    hasReset(window) ? { ...window, percent: 0 } : window
  );

// Whether a reset would make a blocked account usable.
const resetUnblocks = (account) =>
  canUseReset(account) && clearedWindows(account).some(isWindowFull);

// The limits a reset clears, as the account's own windows.
function clearedWindows(account) {
  const { offer, clears } = account.resets;
  const types = offer?.clears ?? clears;
  const windows = currentWindows(account);
  if (account.provider === "codex")
    return types.length ? windows.filter((window) => !window.named) : [];
  const labels = new Set(
    types.map((type) => claudeWindowLabel(type).toLowerCase())
  );
  return windows.filter((window) => labels.has(window.label.toLowerCase()));
}

const knownExpiries = ({ expiries }) =>
  expiries
    .map(({ endsAt, count }) => ({ at: quotaTimestamp(endsAt), count }))
    .filter(({ at }) => at > Date.now());

function expiriesText(resets) {
  const known = knownExpiries(resets);
  if (!known.length) return "";
  const times = known.map(
    ({ at, count }) =>
      `${expiryText(at)}${count > 1 && known.length > 1 ? ` (${count})` : ""}`
  );
  return `${resets.saved === 1 ? "expires" : "expire"} ${times.join(", ")}`;
}

// Why the saved resets can't be used from here, if they can't.
function unavailableNote({ unavailable, ineligibleReason }) {
  if (["surface", "mobile"].includes(ineligibleReason))
    return { text: "only usable on claude.ai", link: true };
  switch (unavailable) {
    case "requires_limit":
      return { text: "usable once a limit is full" };
    case "checking":
      return { text: "waiting for the next limits check" };
    case "cooldown":
      return { text: "cooling down after the last one" };
    case "paused":
      return { text: "paused by Claude", link: true };
    case "unsupported_limits":
      return {
        text: "Kleis can\u2019t tell which limits it clears",
        link: true,
      };
    case "not_usable":
      return { text: "not usable right now", link: true };
    default:
      return null;
  }
}

// The next reset to use, when it is about to go to waste. `usable` is false
// while it needs a full limit first.
function expiringReset(account) {
  const { resets } = account;
  if (!resets?.saved || needsReauthorization(account)) return null;
  const nextEndsAt = quotaTimestamp(resets.nextEndsAt);
  const next = knownExpiries(resets).find(({ at }) => at === nextEndsAt);
  if (!next || next.at - Date.now() > EXPIRING_SOON_MS) return null;
  const usable = canUseReset(account);
  if (usable && account.autoUseResets) return null;
  if (!usable && resets.unavailable !== "requires_limit") return null;
  return {
    usable,
    text: expiringText(next),
  };
}

const expiringText = ({ at, count }) =>
  `${countText(count)} expire${count === 1 ? "s" : ""} ${resetCountdown(at)}`;

function resetTagHtml(account) {
  const expiring = expiringReset(account);
  if (expiring)
    return `<span class="tag resets-tag${expiring.usable ? " warn" : ""}">${escapeHtml(expiring.text)}</span>`;
  const helps =
    canUseReset(account) &&
    clearedWindows(account).some((window) => limitSeverity(window.percent));
  return helps
    ? `<span class="tag resets-tag">${countText(account.resets.saved)}</span>`
    : "";
}

function resetsLineHtml(account) {
  const { resets } = account;
  if (!resets) return "";
  const note = unavailableNote(resets);
  const auto = Boolean(account.autoUseResets);
  const cleared = clearedWindows(account).map((window) => window.label);
  const details = [
    resets.saved > 0 && cleared.length && `clears ${cleared.join(" + ")}`,
    expiriesText(resets),
    note?.text,
  ].filter(Boolean);
  let action = "";
  if (canUseReset(account)) {
    action = `<button class="btn btn-sm${resetUnblocks(account) ? " btn-primary" : ""}" type="button" data-action="use-reset" data-account-id="${account.id}" ${mutationAttributes("use-reset", account.id)}>Use reset${kbd("U")}</button>`;
  } else if (note?.link) {
    action = `<a class="link small" href="${CLAUDE_USAGE_URL}" target="_blank" rel="noopener">Open Claude settings</a>`;
  }
  return `<div class="resets"><span class="fact-label">Saved resets</span><span class="resets-copy">${[
    `<span class="resets-value">${resets.saved || "None"} left</span>`,
    ...details.map(escapeHtml),
  ]
    .filter(Boolean)
    .join(
      " \u00b7 "
    )}</span><span class="auto-reset"><button class="switch" type="button" role="switch" aria-checked="${auto}" aria-label="Use resets automatically" data-action="toggle-auto-resets" data-account-id="${account.id}" ${mutationAttributes("toggle-auto-resets", account.id)}></button>Use automatically</span>${action}</div>`;
}

// Whether using a reset now beats waiting. `warn` marks a poor trade.
function resetVerdict(account, cleared) {
  if (!cleared.length)
    return {
      warn: true,
      text: "The provider hasn\u2019t said which limits this clears.",
    };
  const labels = new Set(cleared.map((window) => window.label));
  const uncovered = currentWindows(account).filter(
    (window) => isWindowFull(window) && !labels.has(window.label)
  );
  if (uncovered.length)
    return {
      warn: true,
      text: `${uncovered.map((window) => window.label).join(" and ")} stays full: this reset doesn\u2019t clear it.`,
    };
  const full = cleared.filter(isWindowFull);
  if (!full.length) {
    const expiring = expiringReset(account);
    return expiring
      ? { text: `No limit is full, but ${expiring.text}.` }
      : { warn: true, text: "No limit is full yet, so this spends it early." };
  }
  const freeAt = Math.max(...full.map((window) => window.resetsAt ?? Infinity));
  if (!Number.isFinite(freeAt)) return { text: "Unblocks the account now." };
  return freeAt - Date.now() < WORTH_WAITING_MS
    ? {
        warn: true,
        text: `Waiting ${durationText(freeAt)} clears the limit for free.`,
      }
    : {
        text: `Unblocks the account now instead of ${resetCountdown(freeAt)}.`,
      };
}

const weekdayFormat = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
});

// What a confirmation rests on; when it changes, the answer no longer counts.
const resetPlanKey = (account) =>
  JSON.stringify([
    account.resets.offer.grantId,
    account.resets.offer.clears,
    currentWindows(account).map(({ label, percent }) => [
      label,
      Math.round(percent),
    ]),
  ]);

function resetConfirmation(account) {
  const { resets } = account;
  const cleared = clearedWindows(account);
  const verdict = resetVerdict(account, cleared);
  const rows = cleared
    .map(
      (window) =>
        `<span>${escapeHtml(window.label)}</span><span class="${limitSeverity(window.percent)}">${Math.round(window.percent)}%${window.percent > 0 ? " \u2192 0%" : ""}</span><span class="muted">${window.resetsAt > Date.now() ? `else resets ${escapeHtml(resetCountdown(window.resetsAt))}` : ""}</span>`
    )
    .join("");
  const left = resets.saved - 1;
  const nextEndsAt = quotaTimestamp(resets.nextEndsAt);
  const others = knownExpiries(resets).filter(
    ({ at }) => at !== nextEndsAt && at - Date.now() < EXPIRING_SOON_MS
  );
  const weekly = quotaTimestamp(resets.offer?.weeklyResetsAt);
  const notes = [
    left > 0 ? `${countText(left)} left after this.` : "This is the last one.",
    others.length && `Separately, ${others.map(expiringText).join(" and ")}.`,
    weekly &&
      `The weekly limit still resets on ${weekdayFormat.format(weekly)}.`,
    "This can\u2019t be undone.",
  ].filter(Boolean);
  return {
    title: `Use a reset on ${accountName(account)}?`,
    danger: Boolean(verdict.warn),
    extrasHtml: `${rows ? `<div class="reset-plan">${rows}</div>` : ""}<div class="confirm-notes"><p class="${verdict.warn ? "warn" : "reset-verdict"}">${escapeHtml(verdict.text)}</p><p>${escapeHtml(notes.join(" "))}</p></div>`,
  };
}

const OUTCOME_TOASTS = {
  used: ["Limits reset", "success"],
  already_used: [
    "That reset was already used. Nothing more was spent.",
    "info",
  ],
  nothing_to_reset: [
    "No limit it clears is full yet. No reset was spent.",
    "info",
  ],
  cooldown: [
    "Another reset was used recently. Try again later; none was spent.",
    "info",
  ],
  not_available: [
    "That reset is no longer available. None was spent.",
    "error",
  ],
  unconfirmed: [
    "Not confirmed yet. The next limits check shows whether it was used.",
    "info",
  ],
};

function resetToast({ outcome, resetsLeft }) {
  const [message, type] = OUTCOME_TOASTS[outcome];
  return outcome === "used" && typeof resetsLeft === "number"
    ? [`${message} \u00b7 ${countText(resetsLeft)} left`, type]
    : [message, type];
}

export {
  canUseReset,
  resetUnblocks,
  expiringReset,
  resetTagHtml,
  resetsLineHtml,
  resetConfirmation,
  resetPlanKey,
  resetToast,
};
