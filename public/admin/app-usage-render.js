import { isAccountVisible } from "./app-account-visibility.js";
import {
  $,
  accountById,
  accountUsageForId,
  escapeHtml,
  keyById,
  mutationAttributes,
  state,
  syncMutationControls,
  usageDetail,
} from "./app-core.js";
import {
  DAY_MS,
  SKELETON_HTML,
  UPDATING_HTML,
  accountIssues,
  accountName,
  cacheReadRate,
  cachedRateText,
  formatCompact,
  formatCount,
  isAccountServing,
  isUpdatingLimits,
  keyName,
  normalizeUsage,
  secondsText,
  providerName,
  providerStatusMap,
  reauthorizeDeadline,
  requestsCellHtml,
  shortDate,
  errorCount,
  usageWindowLabel,
} from "./app-render-shared.js";
import { renderWithMotion } from "./app-motion.js";
import { expiringReset, resetUnblocks } from "./app-resets.js";
import { issueAffects, keysUsing } from "./app-routes.js";

/* Usage inside expanded rows */

function usagePanelHtml({ title, columns, head, body }, message, loading) {
  const placeholder = loading
    ? Array.from(
        { length: 3 },
        () => `<div class="row skeleton"><span class="bone"></span></div>`
      ).join("")
    : `<p class="usage-note muted">${escapeHtml(message || "No usage in this window.")}</p>`;
  if (!(loading || message || body)) return "";
  const errorTag = message
    ? ` <span class="usage-status err" title="${escapeHtml(message)}">Unavailable</span>`
    : "";
  const status = loading ? "loading" : message ? "error" : "ready";
  return `<div class="usage-panel" data-flip="${columns}:${status}"><div class="list usage-table"><div class="row thead ${columns}"><span>${title}${errorTag}</span>${head}</div>${body || placeholder}</div></div>`;
}

const DASHBOARD_LOADING_HTML = `<div class="kpis">${["Requests", "Rate-limited", "Errors", "Tokens", "Cache hit rate", "First response"].map((label) => `<div class="kpi"><div class="kpi-label">${label}</div><div class="val"><span class="bone"></span></div><div class="sub">&nbsp;</div></div>`).join("")}</div><div class="chart"><div class="sh"><h2>Requests</h2></div><div class="plot"><span class="bone chart-bone"></span></div></div><div class="tables">${["By provider", "Top keys"].map((label) => `<div><div class="sh"><h2>${label}</h2></div><div class="list dashboard-table">${SKELETON_HTML}</div></div>`).join("")}</div>`;

function usageSlotHtml(kind, id) {
  const entry = usageDetail(kind, id);
  const data = entry?.data;
  const loading = !data && entry?.status !== "error";
  const message = entry?.status === "error" ? entry.error : "";
  return [
    peersListHtml(kind, data, message, loading),
    modelListHtml(data?.models, message, loading),
  ]
    .filter(Boolean)
    .join("");
}

function renderUsageSlot(kind, id) {
  const slot = document.querySelector(`[data-usage-for="${kind}:${id}"]`);
  if (!slot) return;
  renderWithMotion(slot.closest(".tab-panel"), () => {
    slot.innerHTML = usageSlotHtml(kind, id);
  });
}

function modelListHtml(rows, message, loading) {
  const body = [...(rows || [])]
    .sort((a, b) => (b.requestCount ?? 0) - (a.requestCount ?? 0))
    .map((row) => {
      const usage = normalizeUsage(row);
      return `<div class="row t-model"><span class="name"><span class="mono ellipsis">${escapeHtml(row.model?.trim() || "(unknown)")}</span><span class="tag d">${escapeHtml(`${providerName(row.provider)} \u00b7 ${row.endpoint}`)}</span></span><span class="num">${requestsCellHtml(row)}</span><span class="num muted">${formatCompact(usage.totalTokens)}</span><span class="num muted d">${cachedRateText(usage)}</span></div>`;
    })
    .join("");
  return usagePanelHtml(
    {
      title: "Model",
      columns: "t-model",
      head: '<span class="num">Requests</span><span class="num">Tokens</span><span class="num d">Cached</span>',
      body,
    },
    message,
    loading
  );
}

// Requests refused before an account was chosen are stored under this id.
const NOT_ROUTED_ACCOUNT_ID = "__missing__";

function peersListHtml(kind, data, message, loading) {
  const byKey = kind === "account";
  const total = normalizeUsage(data?.totals).requestCount;
  const rows = byKey
    ? [...(data?.apiKeys || [])].sort(
        (a, b) => (b.requestCount ?? 0) - (a.requestCount ?? 0)
      )
    : (data?.accounts || []).filter((row) => {
        const account = accountById(row.providerAccountId);
        return (
          !account ||
          isAccountVisible(account, {
            showFreeTier: state.showFreeTier,
            usage: row,
          })
        );
      });
  const body = rows
    .map((row) => {
      const usage = normalizeUsage(row);
      const share = total
        ? `${((usage.requestCount / total) * 100).toFixed(1)}%`
        : "\u2014";
      const id = byKey ? row.apiKeyId : row.providerAccountId;
      const record = byKey ? keyById(id) : accountById(id);
      const link = record
        ? ` data-${byKey ? "key" : "account"}-id="${escapeHtml(id)}" tabindex="0" role="button"`
        : "";
      const name = byKey
        ? `<span class="ellipsis">${apiKeyDisplayHtml(id)}</span>`
        : `<span class="name"><span class="ellipsis">${accountDisplayHtml(id)}</span><span class="tag d">${escapeHtml(providerName(row.provider))}</span></span>`;
      return `<div class="row t-bykey"${link}>${name}<span class="num">${requestsCellHtml(row)}</span><span class="num muted">${share}</span><span class="num muted d">${formatCompact(usage.totalTokens)}</span><span class="num muted d">${cachedRateText(usage)}</span></div>`;
    })
    .join("");
  return usagePanelHtml(
    {
      title: byKey ? "Key" : "Account",
      columns: "t-bykey",
      head: '<span class="num">Requests</span><span class="num">Share</span><span class="num d">Tokens</span><span class="num d">Cached</span>',
      body,
    },
    message,
    loading
  );
}

function accountDisplayHtml(id) {
  if (id === NOT_ROUTED_ACCOUNT_ID)
    return '<span class="muted" title="Refused before an account was chosen">Not routed</span>';
  const account = accountById(id);
  return account
    ? escapeHtml(accountName(account))
    : `<span class="mono muted" title="${escapeHtml(id)}">Removed account</span>`;
}

function apiKeyDisplayHtml(apiKeyId) {
  const key = keyById(apiKeyId);
  if (key) return escapeHtml(keyName(key));
  return `<span class="mono muted">${escapeHtml(apiKeyId.slice(0, 8))}\u2026</span>`;
}

/* Overview */

const ATTENTION_GROUPS = [
  ["broken", "Broken"],
  ["blocked", "Blocked now"],
  ["soon", "Coming up"],
];

function attentionItems() {
  const statuses = providerStatusMap();
  return state.accounts
    .filter(
      (account) =>
        isAccountServing(account, statuses) &&
        isAccountVisible(account, {
          showFreeTier: state.showFreeTier,
          usage: accountUsageForId(account.id),
        })
    )
    .map((account) => {
      const issues = accountIssues(account);
      const expiring = expiringReset(account);
      if (expiring) {
        const at = issues.findIndex((issue) => issue.group === "hot");
        issues.splice(at < 0 ? issues.length : at, 0, {
          group: "soon",
          severity: expiring.usable ? "warn" : "",
          text: `${expiring.text} unused${expiring.note ? `, ${expiring.note}` : ""}`,
          when: "",
        });
      }
      const keys = keysUsing(account.id).filter((key) =>
        issues.some(
          (issue) =>
            issue.group === issues[0].group &&
            issueAffects(issue, key, account.provider)
        )
      );
      return { account, issues, keys };
    })
    .filter(({ issues }) => issues.length)
    .sort((a, b) => b.keys.length - a.keys.length);
}

function affectedKeysText(keys) {
  if (!state.keysLoaded) return "";
  if (!keys.length) return "no keys use it";
  const names = `used by ${keys.slice(0, 2).map(keyName).join(", ")}`;
  return keys.length > 2 ? `${names} +${keys.length - 2}` : names;
}

function attentionActions(account, group) {
  if (isUpdatingLimits(account.id)) return UPDATING_HTML;
  const button = (label, action) =>
    `<button class="btn btn-sm" type="button" data-action="${action}" data-account-id="${account.id}" ${mutationAttributes(action, account.id)}>${label}</button>`;
  if (group === "blocked")
    return resetUnblocks(account) ? button("Use reset", "use-reset") : "";
  if (group === "broken" || reauthorizeDeadline(account))
    return `${account.provider === "claude" ? button("Share link", "share-reauth-link") : ""}${button("Reauthorize", "reauthorize-account")}`;
  return expiringReset(account)?.usable ? button("Use reset", "use-reset") : "";
}

function attentionRowHtml({ account, issues, keys }) {
  const [{ group, severity }] = issues;
  const text = issues
    .map((issue) => [issue.text, issue.when].filter(Boolean).join(", "))
    .join(" \u00b7 ");
  const affected = affectedKeysText(keys);
  return `<div class="row attn" data-flip="attention:${account.id}" data-account-id="${account.id}" tabindex="0" role="button"><span class="dot ${severity}"></span><span class="name"><span class="ellipsis">${escapeHtml(accountName(account))}</span><span class="tag">${escapeHtml(providerName(account.provider))}</span></span><span class="ellipsis d" title="${escapeHtml(text)}">${escapeHtml(text)}</span><span class="muted small ellipsis d" title="${escapeHtml(keys.map(keyName).join(", "))}">${escapeHtml(affected)}</span><span class="attn-actions">${attentionActions(account, group)}</span><span class="l2">${escapeHtml(text)}${affected ? `<br>${escapeHtml(affected)}` : ""}</span></div>`;
}

function renderAttention() {
  if (state.overviewReady) renderWithMotion($("#panel-usage"), updateAttention);
}

function updateAttention() {
  const items = attentionItems();
  const inGroup = (group) =>
    items.filter(({ issues }) => issues[0].group === group);
  const groups = ATTENTION_GROUPS.map(([group, label]) => {
    const rows = inGroup(group);
    return rows.length
      ? `<div class="attn-group" data-flip="attention:${group}"><span class="cap">${label}</span><span class="muted small">${rows.length}</span></div><div class="group-rows">${rows.map(attentionRowHtml).join("")}</div>`
      : "";
  }).join("");
  const hot = inGroup("hot")
    .map(
      ({ account, issues }) =>
        `<button class="link small" type="button" data-account-id="${account.id}">${escapeHtml(`${accountName(account)} ${issues[0].text}`)}</button>`
    )
    .join("");
  $("#attention").innerHTML =
    groups || hot
      ? `<div class="sh" data-flip="attention"><h2>Needs attention</h2></div><div class="list">${groups}${hot ? `<div class="attn-hot" data-flip="attention:hot"><span class="cap">Running hot</span>${hot}</div>` : ""}</div>`
      : "";
  syncMutationControls();
}

function deltaText(current, previous) {
  if (!previous) return "";
  const pct = Math.round(((current - previous) / previous) * 100);
  if (pct === 0) return "0%";
  return `${pct > 0 ? "+" : "\u2212"}${Math.abs(pct)}%`;
}

// Opens a panel under the numbers; the open one is state.overviewPanel.
function kpiHtml({ label, value, sub = "", panel = "", cls = "" }) {
  const body = `<span class="kpi-label">${label}</span><span class="val${cls ? ` ${cls}` : ""}">${value}</span><span class="sub">${sub}</span>`;
  return panel
    ? `<button class="kpi" type="button" data-carry="${label}" data-panel="${panel}" aria-expanded="${state.overviewPanel === panel}">${body}</button>`
    : `<div class="kpi">${body}</div>`;
}

function kpisHtml(data, metrics, windowLabel) {
  const previous = normalizeUsage(data.previousTotals);
  const cached = cacheReadRate(
    metrics.inputTotalTokens,
    metrics.cacheReadTokens
  );
  const requestsDelta = deltaText(metrics.requestCount, previous.requestCount);
  const errors = errorCount(metrics);
  const limitedKeys = data.rateLimitedKeyCount;
  const repaid = cacheMisses(data).total;
  const failures = data.failures?.length ? "failures" : "";
  return `<div class="kpis">${[
    {
      label: "Requests",
      value: formatCompact(metrics.requestCount),
      sub: requestsDelta && `${requestsDelta} vs previous ${windowLabel}`,
    },
    {
      label: "Rate-limited",
      value: formatCompact(metrics.rateLimitCount),
      sub: limitedKeys
        ? `on ${limitedKeys} key${limitedKeys === 1 ? "" : "s"}`
        : "No limits hit",
      panel: metrics.rateLimitCount ? failures : "",
    },
    {
      label: "Errors",
      value: formatCompact(errors),
      cls: errors ? "warn" : "",
      sub: errors
        ? `${((errors / metrics.requestCount) * 100).toFixed(1)}% of requests`
        : "None",
      panel: errors ? failures : "",
    },
    {
      label: "Tokens",
      value: formatCompact(metrics.totalTokens),
      sub: deltaText(metrics.totalTokens, previous.totalTokens),
    },
    {
      label: "Cache hit rate",
      value: cached === null ? "\u2014" : `${cached}%`,
      sub: repaid ? `${formatCompact(repaid)} tokens paid again` : "",
      panel: repaid ? "cache" : "",
    },
    {
      // Recorded when the upstream starts answering, not when a stream ends.
      label: "First response",
      value: metrics.requestCount
        ? secondsText(metrics.avgLatencyMs)
        : "\u2014",
      sub: metrics.requestCount
        ? `average \u00b7 max ${secondsText(metrics.maxLatencyMs)}`
        : "",
    },
  ]
    .map(kpiHtml)
    .join("")}</div>`;
}

function failuresPanelHtml(data) {
  const rows = (data.failures || [])
    .map((row) => {
      const usage = normalizeUsage(row);
      const errors = errorCount(usage);
      const kinds = [
        [usage.upstreamErrorCount, "from the provider"],
        [usage.proxyErrorCount, "in Kleis"],
        [usage.unclassifiedFailureCount, "rejected"],
      ]
        .filter(([count]) => count)
        .map(([count, kind]) => `${formatCount(count)} ${kind}`)
        .join(", ");
      const share = (
        ((usage.rateLimitCount + errors) / usage.requestCount) *
        100
      ).toFixed(1);
      const link = keyById(row.apiKeyId)
        ? ` data-key-id="${escapeHtml(row.apiKeyId)}" tabindex="0" role="button"`
        : "";
      return `<div class="row t-fail"${link}><span class="ellipsis">${apiKeyDisplayHtml(row.apiKeyId)} <span class="muted">\u2192 ${accountDisplayHtml(row.providerAccountId)}</span></span><span class="num">${formatCount(usage.rateLimitCount)}</span><span class="num${errors ? " warn" : ""}" title="${escapeHtml(kinds)}">${formatCount(errors)}</span><span class="num muted d">${share}% of ${formatCount(usage.requestCount)}</span></div>`;
    })
    .join("");
  const omitted = data.failureCount - data.failures.length;
  const more = omitted
    ? `<p class="list-note muted">${formatCount(omitted)} more with fewer failures</p>`
    : "";
  return `<div class="sh"><h2>Failed requests</h2><span class="muted small">by key and account</span></div><div class="list dashboard-table"><div class="row thead t-fail"><span>Key</span><span class="num">Rate-limited</span><span class="num">Errors</span><span class="num d">Share</span></div>${rows}${more}</div>`;
}

const CACHE_MISS_REASONS = [
  ["expired", "Idle too long, cache expired"],
  ["account", "Account changed"],
  ["changed", "Prompt, tools or model changed"],
  ["unknown", "Unknown"],
];

function cacheMisses(data) {
  const providers = data.promptCacheRepaid || [];
  const sum = (group) =>
    group ? CACHE_MISS_REASONS.reduce((n, [key]) => n + group[key], 0) : 0;
  const side = providers.reduce((n, row) => n + sum(row.side), 0);
  return {
    providers,
    side,
    total: side + providers.reduce((n, row) => n + sum(row.main), 0),
  };
}

function cachePanelHtml(data, metrics) {
  const { providers, side, total } = cacheMisses(data);
  const share = ((total / metrics.inputTotalTokens) * 100).toFixed(1);
  const columns = `style="--providers:${providers.length}"`;
  const rows = CACHE_MISS_REASONS.map(([reason, label]) => {
    const tokens = providers.map((row) => row.main[reason] + row.side[reason]);
    const all = tokens.reduce((n, count) => n + count, 0);
    return { all, label, tokens };
  })
    .filter(({ all }) => all)
    .sort((a, b) => b.all - a.all)
    .map(
      ({ all, label, tokens }) =>
        `<div class="row static t-miss" ${columns}><span class="ellipsis">${label}</span><span class="bar d"><i style="width:${(all / total) * 100}%"></i></span>${tokens.map((count) => `<span class="num muted">${count ? formatCompact(count) : "\u2014"}</span>`).join("")}<span class="num d">${Math.round((all / total) * 100)}%</span></div>`
    )
    .join("");
  const notes = [
    `${formatCompact(total)} tokens paid again, ${share}% of input`,
    side && `${formatCompact(side)} of it by subagents and side requests`,
  ].filter(Boolean);
  return `<div class="sh"><h2>Prompt-cache misses</h2><span class="muted small">${notes.join(" \u00b7 ")}</span></div><div class="list dashboard-table"><div class="row thead t-miss" ${columns}><span>Reason</span><span class="d"></span>${providers.map((row) => `<span class="num">${escapeHtml(providerName(row.provider))}</span>`).join("")}<span class="num d">Share</span></div>${rows}</div>`;
}

function overviewPanelHtml(data, metrics) {
  if (state.overviewPanel === "failures" && data.failures?.length)
    return `<div class="kpi-panel" data-flip="failures">${failuresPanelHtml(data)}</div>`;
  if (state.overviewPanel === "cache" && cacheMisses(data).total)
    return `<div class="kpi-panel" data-flip="cache">${cachePanelHtml(data, metrics)}</div>`;
  return "";
}

function providerTableHtml(data, metrics) {
  const providers = data.byProvider || [];
  const models = new Map();
  for (const row of data.byModel || []) {
    const name = row.model?.trim() || "(unknown)";
    const group = models.get(row.provider) ?? new Map();
    const entry = group.get(name) ?? {
      requestCount: 0,
      totalTokens: 0,
      inputTotalTokens: 0,
      cacheReadTokens: 0,
    };
    const usage = normalizeUsage(row);
    entry.requestCount += usage.requestCount;
    entry.totalTokens += usage.totalTokens;
    entry.inputTotalTokens += usage.inputTotalTokens;
    entry.cacheReadTokens += usage.cacheReadTokens;
    group.set(name, entry);
    models.set(row.provider, group);
  }
  const rows = providers
    .map((row) => {
      const usage = normalizeUsage(row);
      const share = metrics.requestCount
        ? Math.round((usage.requestCount / metrics.requestCount) * 100)
        : 0;
      const modelRows = Array.from(models.get(row.provider) ?? [])
        .sort((a, b) => b[1].requestCount - a[1].requestCount)
        .map(
          ([name, entry]) =>
            `<div class="row t-prov"><span class="model ellipsis">${escapeHtml(name)}</span><span class="num muted">${formatCount(entry.requestCount)}</span><span></span><span class="num muted d">${formatCompact(entry.totalTokens)}</span><span class="num muted d">${cachedRateText(entry)}</span></div>`
        )
        .join("");
      return `<div class="row t-prov"><span>${escapeHtml(providerName(row.provider))}</span><span class="num">${formatCount(usage.requestCount)}</span><span class="num muted">${share}%</span><span class="num d">${formatCompact(usage.totalTokens)}</span><span class="num muted d">${cachedRateText(usage)}</span></div>${modelRows}`;
    })
    .join("");

  return `<div><div class="sh"><h2>By provider</h2></div><div class="list dashboard-table" tabindex="0" aria-label="Usage by provider"><div class="row thead t-prov"><span>Provider</span><span class="num">Requests</span><span class="num">Share</span><span class="num d">Tokens</span><span class="num d">Cached</span></div>${rows || '<p class="list-note muted">No usage in this window.</p>'}</div></div>`;
}

function topKeysHtml(data, metrics) {
  const rows = (data.byKey || []).slice(0, 5);
  const body = rows
    .map((row) => {
      const share = metrics.requestCount
        ? ((row.requestCount / metrics.requestCount) * 100).toFixed(1)
        : "0.0";
      return `<div class="row t-keys" data-key-id="${escapeHtml(row.apiKeyId)}" tabindex="0" role="button"><span class="ellipsis">${apiKeyDisplayHtml(row.apiKeyId)}</span><span class="num">${formatCount(row.requestCount)}</span><span class="num muted">${share}%</span><span class="num muted d">${cachedRateText(row)}</span></div>`;
    })
    .join("");
  return `<div><div class="sh"><h2>Top keys</h2><div class="right"><button class="link small" type="button" data-action="go-keys">View all keys</button></div></div><div class="list dashboard-table" tabindex="0" aria-label="Top keys"><div class="row thead t-keys"><span>Key</span><span class="num">Requests</span><span class="num">Share</span><span class="num d">Cached</span></div>${body || '<p class="list-note muted">No usage in this window.</p>'}</div></div>`;
}

function renderDashboard(rawData) {
  if (!state.accountsLoaded) return;
  state.overviewReady = true;
  renderWithMotion($("#panel-usage"), () => updateDashboard(rawData));
}

function updateDashboard(rawData) {
  $("#overview-loading").hidden = true;
  $("#attention").hidden = false;
  $("#dash-content").hidden = false;
  updateAttention();
  const el = $("#dash-content");
  const data = rawData || {};
  const metrics = normalizeUsage(data?.totals);

  const width = el.clientWidth || 1200;
  const windowLabel = usageWindowLabel(data.windowMs ?? state.windowMs);
  el.innerHTML = [
    kpisHtml(data, metrics, windowLabel),
    overviewPanelHtml(data, metrics),
    requestChartHtml(data, width),
    `<div class="tables" data-flip="tables">${providerTableHtml(data, metrics)}${topKeysHtml(data, metrics)}</div>`,
  ].join("");

  const plot = el.querySelector(".plot");
  if (plot?.querySelector(".plot-svg")) {
    let frame = 0;
    let pointerX = 0;
    plot.addEventListener("pointermove", (event) => {
      pointerX = event.clientX;
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        showChartHover(plot, pointerX);
      });
    });
    plot.addEventListener("pointerleave", () => {
      cancelAnimationFrame(frame);
      frame = 0;
      hideChartHover(plot);
    });
  }
}

const TICK_STEPS_MS = [
  5, 10, 15, 30, 60, 120, 180, 240, 360, 720, 1440, 2880, 7200, 10_080,
].map((minutes) => minutes * 60_000);

function chartTicks(start, end, plotWidth) {
  const maxTicks = Math.max(2, Math.min(8, Math.floor(plotWidth / 80)));
  const step =
    TICK_STEPS_MS.find((ms) => (end - start) / ms <= maxTicks) ??
    TICK_STEPS_MS.at(-1);
  const ticks = [];
  const cursor = new Date(start);
  cursor.setHours(0, 0, 0, 0);
  if (step >= DAY_MS) {
    if (cursor.getTime() < start) cursor.setDate(cursor.getDate() + 1);
    while (cursor.getTime() <= end) {
      ticks.push({ at: cursor.getTime(), date: true });
      cursor.setDate(cursor.getDate() + step / DAY_MS);
    }
    return ticks;
  }
  for (let at = cursor.getTime(); at <= end; at += step) {
    if (at < start) continue;
    const date = new Date(at);
    ticks.push({
      at,
      date: date.getHours() === 0 && date.getMinutes() === 0,
    });
  }
  return ticks;
}

function bucketLabel(bucketSizeMs) {
  const minutes = Math.round(bucketSizeMs / 60_000);
  if (minutes === 1) return "minute";
  if (minutes < 60) return `${minutes} minutes`;
  const hours = minutes / 60;
  return hours === 1 ? "hour" : `${hours} hours`;
}

const timeFormat = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
});

const dayFormat = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
});

const timeLabel = (timestamp) => timeFormat.format(timestamp);

const chart = {
  slots: [],
  current: [],
  previous: null,
  width: 0,
  plotWidth: 0,
  x: () => 0,
  y: () => 0,
};

function niceCeil(value) {
  const magnitude = 10 ** Math.floor(Math.log10(value));
  for (const factor of [1, 2, 2.5, 5, 10]) {
    if (factor * magnitude >= value) return factor * magnitude;
  }
  return 10 * magnitude;
}

function requestChartHtml(data, width) {
  const size = data.bucketSizeMs;
  const buckets = data.buckets || [];
  if (!size || !buckets.length) return emptyChartHtml();
  const windowMs = data.windowMs ?? state.windowMs;
  const end =
    typeof data.now === "number" ? data.now : buckets.at(-1).bucketStart + size;
  const since = typeof data.since === "number" ? data.since : end - windowMs;
  const first = Math.floor(since / size) * size;
  const last = Math.floor((end - 1) / size) * size;
  const slots = [];
  for (let at = first; at <= last; at += size) slots.push(at);
  if (slots.length < 2) return emptyChartHtml();

  const counts = new Map(
    buckets.map((bucket) => [bucket.bucketStart, bucket.requestCount])
  );
  const previousCounts = new Map(
    (data.previousBuckets || []).map((bucket) => [
      bucket.bucketStart + windowMs,
      bucket.requestCount,
    ])
  );
  const current = slots.map((at) => counts.get(at) ?? 0);
  const previous = data.previousBuckets?.length
    ? slots.map((at) => previousCounts.get(at) ?? 0)
    : null;

  const height = width < 640 ? 128 : 160;
  const top = 8;
  const plotWidth = width - 48;
  const plotHeight = height - top - 24;
  const step = niceCeil(Math.max(3, ...current, ...(previous || [])) / 3);
  const yMax = step * 3;
  const x = (index) => (index / (slots.length - 1)) * plotWidth;
  const y = (value) => top + (1 - value / yMax) * plotHeight;
  const points = (series) =>
    series
      .map((value, index) => `${x(index).toFixed(1)},${y(value).toFixed(1)}`)
      .join(" ");
  Object.assign(chart, { slots, current, previous, width, plotWidth, x, y });

  let svg = `<svg class="plot-svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Requests per ${bucketLabel(size)}"><g class="grid">`;
  for (let k = 0; k <= 3; k++) {
    const gy = Math.round(y(step * k)) + 0.5;
    const label = formatCompact(step * k).replace(/\.0(?=[KMBT])/, "");
    svg += `<line x1="0" x2="${plotWidth}" y1="${gy}" y2="${gy}"/><text x="${width}" y="${gy + 4}" text-anchor="end">${label}</text>`;
  }
  svg += "</g><g>";
  for (const tick of chartTicks(first, last, plotWidth)) {
    const tx = ((tick.at - first) / (last - first)) * plotWidth;
    if (tx > plotWidth - 40) continue;
    svg += `<text x="${tx.toFixed(1)}" y="${height - 4}">${escapeHtml(tick.date ? shortDate(tick.at) : timeLabel(tick.at))}</text>`;
  }
  svg += "</g>";
  if (previous)
    svg += `<polyline class="line-prev" points="${points(previous)}"/>`;
  svg += `<polyline class="line" points="${points(current)}"/><g class="hover" visibility="hidden"><line class="hover-line" y1="${top}" y2="${top + plotHeight}"/><circle class="hover-dot" r="3"/></g></svg>`;

  const windowLabel = usageWindowLabel(windowMs);
  const range =
    windowMs >= 2 * DAY_MS
      ? `${shortDate(first)} \u2013 ${shortDate(end)}`
      : `Last ${windowLabel}`;
  return `<div class="chart" data-flip="chart">
    <div class="sh"><h2>Requests</h2><span class="muted small">per ${bucketLabel(size)}</span>
      <div class="right legend"><span><i class="sw"></i>${escapeHtml(range)}</span>${previous ? `<span><i class="sw prev"></i>Previous ${escapeHtml(windowLabel)}</span>` : ""}</div>
    </div>
    <div class="plot">${svg}<div class="tip" hidden></div></div>
  </div>`;
}

function emptyChartHtml() {
  return '<div class="chart" data-flip="chart"><div class="sh"><h2>Requests</h2></div><div class="plot"><p class="usage-note muted">No usage in this window.</p></div></div>';
}

function showChartHover(plot, clientX) {
  if (chart.slots.length < 2) return;
  const offset = clientX - plot.getBoundingClientRect().left;
  const index = Math.max(
    0,
    Math.min(
      chart.slots.length - 1,
      Math.round((offset / chart.plotWidth) * (chart.slots.length - 1))
    )
  );
  const hx = chart.x(index);
  const hover = plot.querySelector(".hover");
  hover.setAttribute("visibility", "visible");
  const line = hover.querySelector(".hover-line");
  line.setAttribute("x1", String(Math.round(hx) + 0.5));
  line.setAttribute("x2", String(Math.round(hx) + 0.5));
  const dot = hover.querySelector(".hover-dot");
  dot.setAttribute("cx", hx.toFixed(1));
  dot.setAttribute("cy", chart.y(chart.current[index]).toFixed(1));

  const at = new Date(chart.slots[index]);
  const day = dayFormat.format(at);
  const tip = plot.querySelector(".tip");
  tip.innerHTML = `<span class="muted">${escapeHtml(`${day} \u00b7 ${timeLabel(at)}`)}</span><span>${formatCount(chart.current[index])} requests</span>${chart.previous ? `<span class="muted">prev ${formatCount(chart.previous[index])}</span>` : ""}`;
  tip.hidden = false;
  const tipWidth = tip.offsetWidth;
  const left =
    hx + 12 + tipWidth > chart.plotWidth ? hx - 12 - tipWidth : hx + 12;
  tip.style.left = `${Math.max(0, left)}px`;
}

function hideChartHover(plot) {
  plot.querySelector(".hover")?.setAttribute("visibility", "hidden");
  const tip = plot.querySelector(".tip");
  if (tip) tip.hidden = true;
}

export {
  DASHBOARD_LOADING_HTML,
  usageSlotHtml,
  renderUsageSlot,
  renderAttention,
  renderDashboard,
};
