import { $, api, escapeHtml, state } from "./app-core.js";
import { providerName, shortDate } from "./app-render-shared.js";

const clock = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  hour: "numeric",
  minute: "2-digit",
});
const day = new Intl.DateTimeFormat("en-US", { weekday: "short" });
const localTime = (at) => `${shortDate(at)} · ${clock.format(at)}`;
const percent = (value) => `${Math.round(value * 10) / 10}%`;

export async function loadCapacity() {
  const { accountsRequestSeq, dashboardRequestSeq } = state;
  let data;
  try {
    data = await api("/admin/usage/capacity");
  } catch {
    data = { error: true };
  }
  if (
    state.accountsRequestSeq !== accountsRequestSeq ||
    state.dashboardRequestSeq !== dashboardRequestSeq
  )
    return;
  state.capacity = data;
  renderCapacity();
}

export function renderCapacity() {
  const section = $("#capacity");
  const data = state.capacity;
  if (!section || !data) return;
  if (data.error) {
    section.innerHTML = '<p class="muted">Weekly capacity unavailable.</p>';
    return;
  }
  if (!data.pools.length) {
    section.replaceChildren();
    return;
  }
  section.innerHTML = `<div class="sh"><h2>Weekly capacity</h2><div class="right legend"><span><i class="sw"></i>Remaining</span><span><i class="sw"></i>Forecast</span></div></div>`;
  for (const pool of data.pools) {
    const card = document.createElement("article");
    card.className = "capacity";
    section.append(card);
    drawCard(card, pool, data);
  }
}

function drawCard(card, pool, data) {
  const { provider, enabled, families, needsSignIn } = pool;
  const chosen = state.capacityFamilies.get(provider) ?? "All models";
  const family = families.find((f) => f.name === chosen) ?? families[0];
  const count = family?.accounts.length ?? 0;
  const warning = needsSignIn
    ? ` <span class="warn">· ${needsSignIn} ${needsSignIn === 1 ? "needs" : "need"} sign-in</span>`
    : "";
  const title = `${providerName(provider)} <span class="muted">· ${count < enabled ? `${count} of ` : ""}${enabled} account${enabled === 1 ? "" : "s"}</span>${warning}`;
  if (!family) {
    card.innerHTML = `<h3>${title}</h3><p class="muted">${needsSignIn === enabled ? "Sign in to see weekly capacity." : "Waiting for weekly limits."}</p>`;
    return;
  }
  const buttons = families
    .map(
      (f) =>
        `<button type="button" aria-pressed="${f === family}" class="${f === family ? "active" : ""}">${escapeHtml(f.name)} <span>${percent(f.remaining)}</span></button>`
    )
    .join("");
  const rate = family.burn === null ? "—" : `${family.burn.toFixed(1)}%/h`;
  card.innerHTML = `<div class="capacity-heading"><h3>${title}</h3>
    <div class="seg" role="group" aria-label="${providerName(provider)} weekly limits">${buttons}</div></div>
    <div class="capacity-heading"><div><strong>${percent(family.remaining)}</strong><span class="unit"> of ${count * 100}%</span></div>
    <div class="small"><span class="muted">Burn, last 3h:</span> ${rate}</div></div>
    <div class="capacity-plot"></div>`;
  for (const [index, button] of card.querySelectorAll("button").entries()) {
    button.addEventListener("click", () => {
      if (families[index] === family) return;
      state.capacityFamilies.set(provider, families[index].name);
      drawCard(card, pool, data);
      card.querySelector(".active").focus({ preventScroll: true });
    });
  }
  drawPlot(card.querySelector(".capacity-plot"), family, data, provider);
}

function drawPlot(plot, family, { since, now, until }, provider) {
  const { accounts, history, projection, emptyAt, burn, remaining } = family;
  const width = plot.clientWidth;
  if (!width) return;
  const right = width - 43;
  const top = 25;
  const bottom = width < 600 ? 131 : 153;
  const max = accounts.length * 100;
  const x = (at) => (right * (at - since)) / (until - since);
  const y = (value) => bottom - ((bottom - top) * value) / max;
  const path = (points) =>
    points
      .map((p) => `${x(p.at).toFixed(1)},${y(p.remaining).toFixed(1)}`)
      .join(" ");
  const fill = `capacity-${provider}`;
  const summary =
    emptyAt !== null
      ? `Empty ${localTime(emptyAt)}`
      : family.stale
        ? "No recent readings"
        : burn === null
          ? "Gathering history"
          : `Lasts past ${shortDate(until)}`;
  let grid = "";
  for (const value of [0, max / 2, max]) {
    grid += `<line x2="${right}" y1="${y(value)}" y2="${y(value)}"/><text x="${width}" y="${y(value) + 4}" text-anchor="end">${value}%</text>`;
  }
  const date = new Date(since);
  date.setHours(0, 0, 0, 0);
  let lastLabel = -Infinity;
  while (date.getTime() < until) {
    const tx = x(date.getTime());
    if (tx >= 0 && tx < right - 8 && tx - lastLabel >= 55) {
      lastLabel = Math.max(20, tx);
      grid += `<text x="${lastLabel}" y="${bottom + 20}" text-anchor="middle">${day.format(date)} ${date.getDate()}</text>`;
    }
    date.setDate(date.getDate() + 1);
  }
  const marker =
    emptyAt === null
      ? `<text x="${right}" y="13" text-anchor="end">${summary}</text>`
      : `
    <line class="empty-guide" x1="${x(emptyAt)}" x2="${x(emptyAt)}" y1="18" y2="${bottom}"/>
    <circle class="empty-point" cx="${x(emptyAt)}" cy="${bottom}" r="3.5"/>
    <text class="empty-time" x="${Math.min(width - 93, Math.max(x(now) + 112, x(emptyAt)))}" y="13" text-anchor="middle">${summary}</text>`;
  const past = path(history);
  plot.innerHTML = `<svg class="plot-svg" width="${width}" height="${bottom + 24}" role="img" aria-label="${escapeHtml(family.name)} weekly capacity. ${summary}">
    <defs><linearGradient id="${fill}" x2="0" y2="1"><stop stop-color="var(--accent)" stop-opacity=".23"/><stop offset="1" stop-color="var(--accent)" stop-opacity=".02"/></linearGradient></defs>
    <g class="grid">${grid}</g>
    <polygon fill="url(#${fill})" points="${x(history[0].at)},${bottom} ${past} ${x(now)},${bottom}"/>
    <polyline class="line" points="${past}"/>
    <polyline class="line projected" points="${path(projection)}"/>
    <line class="hover-line" x1="${x(now)}" x2="${x(now)}" y1="18" y2="${bottom}"/>
    <text x="${x(now)}" y="13" text-anchor="middle">Now</text>
    <circle class="current-point" cx="${x(now)}" cy="${y(remaining)}" r="3.5"/>${marker}
    <g class="hover" visibility="hidden"><line class="hover-line" y1="${top}" y2="${bottom}"/><circle class="hover-dot" r="3"/></g>
    </svg><div class="tip" hidden></div>`;
  const points = history.concat(projection);
  const hover = plot.querySelector(".hover");
  const tip = plot.querySelector(".tip");
  function hide() {
    hover.setAttribute("visibility", "hidden");
    tip.hidden = true;
  }
  function show(event) {
    const left = event.clientX - plot.getBoundingClientRect().left;
    const at = since + (left / right) * (until - since);
    const i = points.findIndex((point) => point.at > at);
    if (i <= 0) return hide();
    const a = points[i - 1];
    const b = points[i];
    const value =
      a.remaining + ((b.remaining - a.remaining) * (at - a.at)) / (b.at - a.at);
    hover.setAttribute("visibility", "visible");
    hover.setAttribute("transform", `translate(${left} 0)`);
    hover.querySelector("circle").setAttribute("cy", y(value));
    tip.textContent = `${localTime(at)} · ${percent(value)}${at > now ? " projected" : ""}`;
    tip.hidden = false;
    tip.style.left = `${Math.max(0, Math.min(width - tip.offsetWidth, left - tip.offsetWidth / 2))}px`;
  }
  plot.addEventListener("pointerdown", show);
  plot.addEventListener("pointermove", show);
  plot.addEventListener("pointerleave", hide);
}
