import { $, escapeHtml, mutationAttributes, state } from "./app-core.js";

function relativeTime(ts) {
  if (!ts) return "never";
  const d = ts - Date.now();
  const abs = Math.abs(d);
  if (abs < 60_000) return d >= 0 ? "in <1m" : "just now";
  if (abs < 3_600_000) {
    const minutes = Math.floor(abs / 60_000);
    return d >= 0 ? `in ${minutes}m` : `${minutes}m ago`;
  }
  if (abs < 86_400_000) {
    const hours = Math.floor(abs / 3_600_000);
    return d >= 0 ? `in ${hours}h` : `${hours}h ago`;
  }
  return shortDate(ts);
}

function tokenStatus(expiresAt) {
  if (!expiresAt) return { label: "unknown", class: "unknown" };
  return expiresAt > Date.now()
    ? { label: "active", class: "active" }
    : { label: "expired", class: "expired" };
}

function maskKey(k) {
  return k.length <= 14 ? k : `${k.slice(0, 9)}\u2026${k.slice(-4)}`;
}

function usageWindowLabel(windowMs) {
  if (windowMs % 86_400_000 === 0 && windowMs > 86_400_000) {
    return `${windowMs / 86_400_000}d`;
  }
  if (windowMs % 3_600_000 === 0) return `${windowMs / 3_600_000}h`;
  if (windowMs % 60_000 === 0) return `${windowMs / 60_000}m`;
  return `${Math.floor(windowMs / 1000)}s`;
}

function usageNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

const countFormat = new Intl.NumberFormat("en-US");
const shortDateFormat = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
});
const longDateFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

function formatCount(value) {
  return countFormat.format(usageNumber(value));
}

const secondsText = (ms) => `${(ms / 1000).toFixed(1)}s`;

function shortDate(timestamp) {
  return shortDateFormat.format(timestamp);
}

function longDate(timestamp) {
  return longDateFormat.format(timestamp);
}

function formatCompact(n) {
  const v = usageNumber(n);
  if (v >= 1_000_000_000_000) return `${(v / 1_000_000_000_000).toFixed(2)}T`;
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}K`;
  return String(v);
}

function cacheReadRate(inputTotalTokens, cacheReadTokens) {
  return inputTotalTokens > 0
    ? Math.round((cacheReadTokens / inputTotalTokens) * 100)
    : null;
}

function cachedRateText(rawUsage) {
  const usage = normalizeUsage(rawUsage);
  const rate = cacheReadRate(usage.inputTotalTokens, usage.cacheReadTokens);
  return rate === null ? "\u2014" : `${rate}%`;
}

function normalizeUsage(rawUsage) {
  const usage = rawUsage || {};
  const metrics = {};
  for (const field of [
    "requestCount",
    "successCount",
    "clientErrorCount",
    "serverErrorCount",
    "authErrorCount",
    "rateLimitCount",
    "proxyErrorCount",
    "upstreamErrorCount",
    "avgLatencyMs",
    "maxLatencyMs",
    "inputTokens",
    "outputTokens",
    "reasoningTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
  ]) {
    metrics[field] = usageNumber(usage[field]);
  }
  metrics.inputTotalTokens = usageNumber(
    usage.inputTotalTokens ??
      metrics.inputTokens + metrics.cacheReadTokens + metrics.cacheWriteTokens
  );
  metrics.totalTokens = usageNumber(
    usage.totalTokens ?? metrics.inputTotalTokens + metrics.outputTokens
  );
  metrics.successRate =
    typeof usage.successRate === "number" && Number.isFinite(usage.successRate)
      ? Math.max(0, Math.min(100, Math.trunc(usage.successRate)))
      : null;
  metrics.unclassifiedFailureCount = Math.max(
    0,
    metrics.clientErrorCount +
      metrics.serverErrorCount +
      metrics.authErrorCount -
      metrics.proxyErrorCount -
      metrics.upstreamErrorCount
  );
  metrics.lastRequestAt = Number.isFinite(usage.lastRequestAt)
    ? usage.lastRequestAt
    : null;
  return metrics;
}

function formatMetadataForInput(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return "";
  }

  return JSON.stringify(metadata, null, 2);
}

const shortId = (value) =>
  value && value.length > 14
    ? `${value.slice(0, 8)}\u2026${value.slice(-4)}`
    : value || "";

const accountLabel = (account) =>
  account.label || account.accountId || shortId(account.id);

function dateInputValue(timestamp) {
  const date = new Date(timestamp);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const PROVIDERS = ["codex", "claude"];
const PROVIDER_NAMES = { codex: "Codex", claude: "Claude" };
const DAY_MS = 86_400_000;

const providerName = (provider) => PROVIDER_NAMES[provider] || provider;
const providerLabel = (provider) => providerName(provider) || "";
const icon = (name) =>
  `<svg width="16" height="16" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
const accountName = (account) =>
  account.label || account.accountId || maskKey(account.id);
const keyName = (key) => key.label || maskKey(key.key);
const hasTraffic = (usage) => normalizeUsage(usage).requestCount > 0;

const actionMutationAttributes = (action, target) =>
  mutationAttributes(
    action === "revoke-key" ? [action, "revoke-key-request"] : action,
    target
  );

function untilText(timestamp) {
  const diff = timestamp - Date.now();
  if (diff <= 0) return relativeTime(timestamp);
  if (diff < 60_000) return "in <1m";
  if (diff < 3_600_000) return `in ${Math.floor(diff / 60_000)}m`;
  if (diff < DAY_MS) return `in ${Math.floor(diff / 3_600_000)}h`;
  return `in ${Math.floor(diff / DAY_MS)}d`;
}

function resetCountdown(timestamp, now = Date.now()) {
  if (!Number.isFinite(timestamp)) return "\u2014";
  const diff = timestamp - now;
  if (diff <= 0) return "now";
  if (diff < 60_000) return "in <1m";
  const minutes = Math.floor(diff / 60_000);
  if (diff < 3_600_000) return `in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (diff < DAY_MS) return `in ${hours}h ${minutes % 60}m`;
  return `in ${Math.floor(hours / 24)}d ${hours % 24}h`;
}

const SKELETON_HTML = Array.from(
  { length: 6 },
  (_, index) =>
    `<div class="row skeleton"><span class="bone" style="width:${[46, 38, 52, 34, 44, 40][index]}%"></span></div>`
).join("");

const listSkeletonRows = (columns) =>
  Array.from(
    { length: 3 },
    () =>
      `<div class="row skeleton ${columns}"><span class="bone"></span><span class="l2">&nbsp;</span></div>`
  ).join("");
const accountColumnsHtml = (requests = "Requests") =>
  `<span class="col d">Limits</span><span class="col num d">Resets</span><span class="col num">${requests}</span><span></span>`;
const ACCOUNT_LOADING_HTML = PROVIDERS.map(
  (provider) =>
    `<div class="group t-acc"><span class="group-name"><span class="cap">${providerName(provider)}</span></span>${accountColumnsHtml()}</div><div class="group-rows">${listSkeletonRows("t-acc")}</div>`
).join("");
const KEY_LOADING_HTML = `<div class="row thead t-key"><span>Label</span><span class="d">Key</span><span class="d">Access</span><span class="num">Requests</span><span class="num d">Last used</span></div>${listSkeletonRows("t-key")}${listSkeletonRows("t-key")}`;

const kbd = (key) => `<span class="kbd" aria-hidden="true">${key}</span>`;

function disclosureHeadingHtml({
  id,
  label,
  count,
  open,
  cursor,
  action,
  note = "",
}) {
  return `<button class="disclosure-heading ${id}-heading${cursor === `${id}-group` ? " cursor" : ""}" type="button" data-cursor-id="${id}-group" data-action="${action}" aria-expanded="${open}" aria-controls="${id}-rows"><span class="group-name"><span class="cap">${escapeHtml(label)}</span><span class="muted small">${count}</span><span class="disclosure-chevron">${icon("chev")}</span></span>${note ? `<span class="disclosure-note">${escapeHtml(note)}</span>` : ""}</button>`;
}

// Hitting a limit isn't an error, so the two are always counted apart.
function failureParts(usage) {
  const errors = errorCount(usage);
  return [
    usage.rateLimitCount && `${formatCount(usage.rateLimitCount)} rate-limited`,
    errors && `${formatCount(errors)} error${errors === 1 ? "" : "s"}`,
  ].filter(Boolean);
}

function requestsCellHtml(rawUsage) {
  const usage = normalizeUsage(rawUsage);
  const count = `<span${usage.requestCount ? "" : ' class="muted"'}>${formatCount(usage.requestCount)}</span>`;
  const failures = failureParts(usage);
  return failures.length
    ? `<span class="warn small">${failures.join(" \u00b7 ")}</span>&ensp;${count}`
    : count;
}

function fact(label, value, subs = [], extra = "") {
  const lines = subs
    .filter(Boolean)
    .map((sub) => `<div class="fact-sub">${sub}</div>`)
    .join("");
  return `<div class="fact"><div class="fact-label">${label}</div><div class="fact-value">${value}</div>${lines}${extra}</div>`;
}

function usageFact(rawUsage, windowMs) {
  const usage = normalizeUsage(rawUsage);
  const label = `Last ${escapeHtml(usageWindowLabel(windowMs))}`;
  if (!usage.requestCount) return fact(label, "0 requests", ["no traffic"]);
  const failures = failureParts(usage);
  return fact(
    label,
    `${formatCount(usage.requestCount)} request${usage.requestCount === 1 ? "" : "s"}`,
    [
      failures.length
        ? `<span class="warn">${failures.join(" \u00b7 ")}</span>`
        : "no errors",
      `first response ${secondsText(usage.avgLatencyMs)} avg`,
      usage.lastRequestAt &&
        `last request ${escapeHtml(relativeTime(usage.lastRequestAt))}`,
    ]
  );
}

function tokensFact(rawUsage) {
  const usage = normalizeUsage(rawUsage);
  const cached = cacheReadRate(usage.inputTotalTokens, usage.cacheReadTokens);
  return fact("Tokens", formatCompact(usage.totalTokens), [
    cached === null ? "" : `${cached}% cached input`,
    usage.outputTokens ? `${formatCompact(usage.outputTokens)} output` : "",
  ]);
}

function formRow(label, description, control, forId = "") {
  const title = forId
    ? `<label for="${forId}">${label}</label>`
    : `<span>${label}</span>`;
  return `<div class="form-row"><div class="form-row-label">${title}${description ? `<p>${description}</p>` : ""}</div><div class="form-row-control">${control}</div></div>`;
}

function formFoot(primaryButton, cancelAction) {
  return `<div class="form-foot"><div></div><div class="form-foot-buttons">${primaryButton}<button class="btn btn-ghost btn-sm" data-action="${cancelAction}" type="button">Cancel</button></div></div>`;
}

/* Inline forms survive list re-renders */

function fieldKey(input) {
  if (input.type === "checkbox" || input.type === "radio") {
    return `${input.name || input.className}:${input.value}`;
  }
  return input.id || `${input.className}:${input.dataset.provider ?? ""}`;
}

const isChoice = (input) => input.type === "checkbox" || input.type === "radio";

function renderPreservingForm(container, html) {
  const form = container.querySelector?.(".inline-form");
  const saved = form
    ? {
        id: form.dataset.form,
        focus: form.contains(document.activeElement)
          ? fieldKey(document.activeElement)
          : null,
        fields: new Map(
          Array.from(
            form.querySelectorAll("input, textarea, select"),
            (input) => [
              fieldKey(input),
              isChoice(input) ? input.checked : input.value,
            ]
          )
        ),
      }
    : null;
  container.innerHTML = html;
  const next = saved && container.querySelector(".inline-form");
  if (!next || next.dataset.form !== saved.id) return;
  for (const input of next.querySelectorAll("input, textarea, select")) {
    const key = fieldKey(input);
    if (saved.fields.has(key)) {
      if (isChoice(input)) input.checked = saved.fields.get(key);
      else input.value = saved.fields.get(key);
    }
    if (key === saved.focus) input.focus();
  }
}

function showLoading(containerId) {
  const el = $(`#${containerId}`);
  if (el && !el.querySelector(".skeleton")) {
    el.innerHTML =
      containerId === "accounts-list" ? ACCOUNT_LOADING_HTML : KEY_LOADING_HTML;
  }
}

// Every failed request except the rate-limited ones.
const errorCount = (usage) =>
  usage.proxyErrorCount +
  usage.upstreamErrorCount +
  usage.unclassifiedFailureCount;

const prefersMotion = () =>
  globalThis.matchMedia?.("(prefers-reduced-motion: no-preference)").matches ??
  false;
const detailResizes = new WeakMap();

// Re-renders replace the list's HTML, so rows are moved from where they were
// to where they now are (FLIP); rows that are new simply appear.
const flipAnimations = new WeakMap();

// `anchor` names a row (its data-flip key) that should stay put on screen;
// the page scrolls to absorb height changes above it.
function renderWithMotion(container, update, { anchor = null } = {}) {
  const anchorTop = anchor
    ? container
        .querySelector?.(`[data-flip="${anchor}"]`)
        ?.getBoundingClientRect().top
    : undefined;
  const before = new Map();
  const details = new Map();
  const animate = prefersMotion() && container.querySelectorAll;
  if (animate) {
    for (const element of container.querySelectorAll("[data-flip]")) {
      before.set(element.dataset.flip, element.getBoundingClientRect().top);
    }
    for (const detail of container.querySelectorAll(
      ".detail:not(.inline-form)"
    )) {
      details.set(detail.dataset.detailFor, {
        height: detail.getBoundingClientRect().height,
        children: new Map(
          Array.from(
            detail.querySelectorAll(DETAIL_MOTION_SELECTOR),
            (element) => [
              detailMotionKey(element),
              element.getBoundingClientRect().top,
            ]
          )
        ),
      });
    }
  }
  // Snapshot the currently displayed geometry before interrupting a resize.
  for (const detail of container.querySelectorAll?.(".detail") || []) {
    detailResizes.get(detail)?.();
  }
  update();
  if (anchorTop !== undefined) {
    const top = container
      .querySelector(`[data-flip="${anchor}"]`)
      ?.getBoundingClientRect().top;
    if (top !== undefined && Math.abs(top - anchorTop) >= 1) {
      window.scrollBy({ top: top - anchorTop, behavior: "instant" });
    }
  }
  if (!(animate && before.size)) return;
  // Positions were read mid-slide; stop those slides so the new layout is
  // measured where it really is, and the next slide starts from where the
  // element was shown.
  for (const element of container.querySelectorAll("[data-flip]")) {
    flipAnimations.get(element)?.cancel();
  }
  let resizing = false;
  for (const detail of container.querySelectorAll(
    ".detail:not(.inline-form)"
  )) {
    const previous = details.get(detail.dataset.detailFor);
    if (previous) resizing = animateDetailResize(detail, previous) || resizing;
  }
  let lead = null;
  let leadDistance = 0;
  const offsets = new Map();
  for (const element of container.querySelectorAll("[data-flip]")) {
    const top = before.get(element.dataset.flip);
    // A newly opened detail travels with the row it belongs to.
    const offset =
      top === undefined
        ? (offsets.get(element.previousElementSibling) ?? 0)
        : top - element.getBoundingClientRect().top;
    if (Math.abs(offset) < 1) continue;
    offsets.set(element, offset);
    // Moving rows are opaque so they slide over the rows they pass.
    element.classList.add("flipping");
    const slide = element.animate(
      [{ transform: `translateY(${offset}px)` }, { transform: "none" }],
      {
        duration: resizing ? 200 : 260,
        easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
      }
    );
    flipAnimations.set(element, slide);
    const done = () => {
      if (flipAnimations.get(element) !== slide) return;
      flipAnimations.delete(element);
      element.classList.remove("flipping", "flipping-lead");
    };
    slide.finished.then(done, done);
    if (Math.abs(offset) > leadDistance) {
      lead = element;
      leadDistance = Math.abs(offset);
    }
  }
  lead?.classList.add("flipping-lead");
}

const DETAIL_MOTION_SELECTOR =
  ".facts > .fact, .daily-tokens, .usage-grid, .actions";

function detailMotionKey(element) {
  if (element.classList.contains("fact"))
    return `fact:${element.querySelector(".fact-label").textContent}`;
  if (element.classList.contains("actions")) return "actions";
  return element.classList.contains("daily-tokens") ? "daily" : "usage";
}

function animateDetailResize(detail, previous) {
  const height = detail.getBoundingClientRect().height;
  if (Math.abs(height - previous.height) < 1) return;
  const timing = { duration: 200, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" };
  const animations = [];
  for (const element of detail.querySelectorAll(DETAIL_MOTION_SELECTOR)) {
    const top = previous.children.get(detailMotionKey(element));
    if (top === undefined) continue;
    const offset = top - element.getBoundingClientRect().top;
    if (Math.abs(offset) >= 1)
      animations.push(
        element.animate(
          [{ transform: `translateY(${offset}px)` }, { transform: "none" }],
          timing
        )
      );
  }
  // The temporary shell keeps sibling FLIP motion compositor-only while the
  // detail itself grows; it is removed as soon as the resize finishes.
  // Moving the detail into the shell would replay its opening animation; the
  // height animation below continues the reveal instead.
  detail.classList.remove("entering");
  const shell = document.createElement("div");
  shell.className = "detail-resize";
  shell.style.height = `${height}px`;
  detail.replaceWith(shell);
  shell.append(detail);
  detail.style.position = "absolute";
  detail.style.width = "100%";
  detail.style.overflow = "hidden";
  const finish = () => {
    if (!detailResizes.has(detail)) return;
    detailResizes.delete(detail);
    for (const animation of animations) animation.cancel();
    detail.style.position = "";
    detail.style.width = "";
    detail.style.overflow = "";
    shell.replaceWith(detail);
  };
  detailResizes.set(detail, finish);
  const animation = detail.animate(
    [{ height: `${previous.height}px` }, { height: `${height}px` }],
    timing
  );
  animations.push(animation);
  animation.finished.then(finish, finish);
  return true;
}

function quotaTimestamp(value) {
  if (typeof value === "number") {
    return value < 10_000_000_000 ? value * 1000 : value;
  }
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

const CODEX_PLAN_LABELS = {
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro",
  prolite: "Pro Lite",
  team: "Team",
  self_serve_business_prolite: "Business Pro",
  self_serve_business_usage_based: "Business, usage-based",
  business: "Business",
  ent26: "Enterprise",
  enterprise_cbp_automation: "Enterprise automation",
  enterprise_cbp_usage_based: "Enterprise, usage-based",
  enterprise: "Enterprise",
  edu: "Education",
  unknown: "Unknown",
};

function spanLabel(seconds, fallback) {
  if (typeof seconds !== "number" || seconds <= 0) return fallback;
  const hours = Math.round(seconds / 3600);
  return hours >= 24 && hours % 24 === 0 ? `${hours / 24}d` : `${hours}h`;
}

function windowEntry(label, window, { scope, spanMs, fetchedAt }) {
  const percent = window?.usedPercent ?? window?.utilization;
  if (typeof percent !== "number" || !Number.isFinite(percent)) return null;
  let resetsAt = quotaTimestamp(window?.resetAt ?? window?.resetsAt);
  if (
    resetsAt === null &&
    Number.isFinite(fetchedAt) &&
    Number.isFinite(window?.resetAfterSeconds)
  ) {
    // Relative resets belong to the snapshot, not the time of each render.
    resetsAt = fetchedAt + window.resetAfterSeconds * 1000;
  }
  return {
    label,
    scope,
    named: scope.kind !== "all",
    spanMs: window.windowSeconds > 0 ? window.windowSeconds * 1000 : spanMs,
    percent: Math.max(0, Math.min(100, percent)),
    resetsAt,
  };
}

const CLAUDE_LIMIT_NAMES = {
  five_hour: "5h",
  seven_day: "7d",
  seven_day_overage_included: "Fable 7d",
  seven_day_opus: "Opus 7d",
  seven_day_sonnet: "Sonnet 7d",
  seven_day_cowork: "Cowork 7d",
  seven_day_omelette: "Omelette 7d",
  seven_day_oauth_apps: "OAuth apps 7d",
};

function claudeWindowLabel(key) {
  return (
    CLAUDE_LIMIT_NAMES[key] ||
    `${key.replace(/^seven_day_/, "").replaceAll("_", " ")} 7d`
  );
}

function claudeNamedWindows(subscription) {
  const windows = new Map();
  const add = (label, window) => {
    if (!Number.isFinite(window?.utilization)) return;
    const key = label.toLowerCase();
    const previous = windows.get(key)?.[1];
    windows.set(key, [
      label,
      {
        ...window,
        utilization: Math.max(previous?.utilization ?? 0, window.utilization),
        resetsAt:
          previous?.utilization > window.utilization
            ? (previous.resetsAt ?? window.resetsAt)
            : (window.resetsAt ?? previous?.resetsAt),
        scope: window.scope ?? previous?.scope,
      },
    ]);
  };
  for (const limit of subscription?.limits || []) {
    if (limit.kind === "weekly_scoped")
      add(`${limit.modelDisplayName || limit.modelId || "Scoped"} 7d`, {
        utilization: limit.percent,
        resetsAt: limit.resetsAt,
        scope: limit.scope,
      });
  }
  for (const [key, window] of Object.entries(
    subscription?.modelWindows || {}
  )) {
    add(claudeWindowLabel(key), window);
  }
  return [...windows.values()];
}

function accountWindows(account) {
  const data = account.quota?.data;
  if (!data) return [];
  const primary = data.status?.primaryWindow || data.subscription?.fiveHour;
  const secondary = data.status?.secondaryWindow || data.subscription?.sevenDay;
  const named =
    data.provider === "codex"
      ? (data.status?.additionalRateLimits || []).flatMap((limit) => {
          const label = limit.limitName || limit.meteredFeature || "Extra";
          return [limit.primaryWindow, limit.secondaryWindow].map((window) => [
            limit.secondaryWindow
              ? `${label} ${spanLabel(window?.windowSeconds, window === limit.primaryWindow ? "5h" : "7d")}`
              : label,
            window,
          ]);
        })
      : claudeNamedWindows(data.subscription);
  // Codex reports each window's length; Claude's are fixed.
  const claude = data.provider === "claude";
  const week = claude ? 7 * DAY_MS : null;
  const { fetchedAt } = account.quota;
  return [
    windowEntry(spanLabel(primary?.windowSeconds, "5h"), primary, {
      scope: { kind: "all" },
      spanMs: claude ? 5 * 3_600_000 : null,
      fetchedAt,
    }),
    windowEntry(spanLabel(secondary?.windowSeconds, "7d"), secondary, {
      scope: { kind: "all" },
      spanMs: week,
      fetchedAt,
    }),
    ...named.map(([label, window]) =>
      windowEntry(label, window, {
        scope: window?.scope ?? { kind: "unknown" },
        spanMs: week,
        fetchedAt,
      })
    ),
  ].filter(Boolean);
}

const hasReset = (window) =>
  window.resetsAt !== null && window.resetsAt <= Date.now();
const isWindowFull = (window) => window.percent >= 100 && !hasReset(window);

function limitSeverity(percent) {
  if (percent >= 100) return "err";
  return percent >= 80 ? "warn" : "";
}

// A window past its reset shows old usage until the next limits check.
const windowSeverity = (window) =>
  hasReset(window) ? "" : limitSeverity(window.percent);

// The full limit that resets last, or else the fullest one.
const tightestWindow = (windows) =>
  windows.reduce((tightest, window) => {
    if (!tightest) return window;
    const full = isWindowFull(window);
    if (full !== isWindowFull(tightest)) return full ? window : tightest;
    const later = full
      ? (window.resetsAt ?? Infinity) > (tightest.resetsAt ?? Infinity)
      : window.percent > tightest.percent;
    return later ? window : tightest;
  }, null);

const isLimitOnAll = ({ scope }) => scope.kind === "all";

// The limit that decides when the account is usable. Model limits only count
// once they are close to full, and never ahead of a full limit on every model.
// Windows past their reset only count when nothing newer is known.
function decidingWindow(account) {
  const all = accountWindows(account);
  const live = all.filter((window) => !hasReset(window));
  const windows = live.length ? live : all;
  const general = tightestWindow(windows.filter(isLimitOnAll));
  if (general && isWindowFull(general)) return general;
  const models = windows.filter(
    (window) => window.scope.kind === "model" && windowSeverity(window)
  );
  return tightestWindow([general, ...models].filter(Boolean));
}

// How much of the window has passed, in percent; null when unknown.
function elapsedPercent({ resetsAt, spanMs }) {
  const left = resetsAt - Date.now();
  return resetsAt && spanMs && left > 0 && left <= spanMs
    ? (1 - left / spanMs) * 100
    : null;
}

const REAUTHORIZE_WARNING_MS = 30 * DAY_MS;

// Claude sign-ins are never refreshed, so a month before the token expires
// the account needs a new sign-in.
function reauthorizeDeadline(account) {
  const left = account.expiresAt - Date.now();
  return account.provider === "claude" &&
    left > 0 &&
    left < REAUTHORIZE_WARNING_MS
    ? account.expiresAt
    : null;
}

// Kleis renews Codex tokens by itself and retries when that fails, so only a
// refused renewal needs a new sign-in. Claude's are never renewed.
const isRefreshRetrying = (account) =>
  account.provider === "codex" &&
  Boolean(account.lastRefreshStatus) &&
  !["success", "reauthorize"].includes(account.lastRefreshStatus);

const isSignInExpired = (account) =>
  account.provider === "claude" &&
  tokenStatus(account.expiresAt).class !== "active";

// A token the provider rejects ends up as "reauthorize". A limits check that
// answers 401 or 403 proves less: the account may still serve requests.
const needsReauthorization = (account) =>
  isSignInExpired(account) || account.lastRefreshStatus === "reauthorize";

const isRateLimited = (quota) => quota?.errorStatus === 429;

// The provider asked us to slow down, but the last limits are still shown.
const isRateLimitedWithData = (quota) =>
  isRateLimited(quota) && Boolean(quota.fetchedAt);

const syncFailureText = (quota) =>
  isRateLimited(quota) ? "Rate limited" : "Sync failed";

// One issue for each full or nearly full limit, the longest wait first. Of the
// limits on every model, a nearly full one only counts when none is full, and
// then only the fullest. A full limit Kleis can't tie to a model may not stop
// anything, so it is only a warning.
function limitIssues(account) {
  const live = accountWindows(account).filter((window) => !hasReset(window));
  const waitOf = (window) =>
    isWindowFull(window) ? (window.resetsAt ?? Infinity) : 0;
  const general = live.filter(isLimitOnAll);
  const full = general.filter(isWindowFull);
  return [
    ...(full.length ? full : [tightestWindow(general)]),
    ...live.filter((window) => !isLimitOnAll(window)),
  ]
    .filter((window) => window && windowSeverity(window))
    .sort((a, b) =>
      waitOf(a) === waitOf(b) ? b.percent - a.percent : waitOf(b) - waitOf(a)
    )
    .map((window) => {
      const full = isWindowFull(window);
      const blocks = full && window.scope.kind !== "unknown";
      return {
        group: blocks ? "blocked" : "hot",
        severity: blocks ? "err" : "warn",
        text: full
          ? `${window.label} limit full`
          : `${window.label} at ${Math.round(window.percent)}%`,
        when: window.resetsAt
          ? `resets ${resetCountdown(window.resetsAt)}`
          : "",
        scope: window.scope,
      };
    });
}

// Worst first.
const ISSUE_GROUPS = ["broken", "blocked", "soon", "hot"];

function accountIssues(account) {
  const issues = [];
  const refreshedAt = account.lastRefreshAt
    ? relativeTime(account.lastRefreshAt)
    : "";
  if (isSignInExpired(account)) {
    issues.push({
      group: "broken",
      severity: "err",
      text: "needs reauthorization",
      when: `expired ${relativeTime(account.expiresAt)}`,
    });
  } else if (account.lastRefreshStatus === "reauthorize") {
    issues.push({
      group: "broken",
      severity: "err",
      text: "needs reauthorization",
      when: refreshedAt,
    });
  } else if (isRefreshRetrying(account)) {
    const expired = tokenStatus(account.expiresAt).class === "expired";
    issues.push({
      group: expired ? "blocked" : "soon",
      severity: expired ? "err" : "warn",
      text: expired
        ? "token expired, retrying the refresh"
        : "token refresh failed, retrying",
      when: refreshedAt,
    });
  }
  // A dead token also fails limit syncs; that is not a separate issue.
  const tokenDead = issues.length > 0;
  const deadline = reauthorizeDeadline(account);
  if (deadline) {
    issues.push({
      group: "soon",
      severity: "warn",
      text: "sign-in ends soon, reauthorize",
      when: `by ${shortDate(deadline)}`,
    });
  }
  const quota = tokenDead ? null : account.quota;
  if (quota?.error && !isRateLimitedWithData(quota)) {
    issues.push({
      group: "soon",
      severity: "warn",
      text: isRateLimited(quota)
        ? "limits rate limited"
        : `limit sync failed${quota.errorStatus ? ` (${quota.errorStatus})` : ""}`,
      when: "",
    });
  }
  return [...issues, ...limitIssues(account)].sort(
    (a, b) => ISSUE_GROUPS.indexOf(a.group) - ISSUE_GROUPS.indexOf(b.group)
  );
}

function providerStatusMap() {
  return new Map(
    (state.providerStatuses || []).map((status) => [status.provider, status])
  );
}

function isAccountServing(account, statuses = providerStatusMap()) {
  return (
    account.enabled !== false &&
    statuses.get(account.provider)?.enabled !== false
  );
}

export {
  claudeWindowLabel,
  relativeTime,
  tokenStatus,
  maskKey,
  usageWindowLabel,
  formatCount,
  formatCompact,
  cacheReadRate,
  cachedRateText,
  normalizeUsage,
  formatMetadataForInput,
  shortId,
  accountLabel,
  dateInputValue,
  providerLabel,
  PROVIDERS,
  DAY_MS,
  providerName,
  icon,
  accountName,
  keyName,
  shortDate,
  longDate,
  hasTraffic,
  actionMutationAttributes,
  untilText,
  resetCountdown,
  SKELETON_HTML,
  accountColumnsHtml,
  kbd,
  disclosureHeadingHtml,
  requestsCellHtml,
  fact,
  usageFact,
  secondsText,
  tokensFact,
  formRow,
  formFoot,
  renderPreservingForm,
  showLoading,
  errorCount,
  renderWithMotion,
  quotaTimestamp,
  CODEX_PLAN_LABELS,
  accountWindows,
  isWindowFull,
  limitSeverity,
  hasReset,
  windowSeverity,
  decidingWindow,
  elapsedPercent,
  reauthorizeDeadline,
  needsReauthorization,
  isRateLimited,
  isRateLimitedWithData,
  syncFailureText,
  accountIssues,
  providerStatusMap,
  isAccountServing,
};
