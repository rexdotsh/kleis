/* Motion across re-renders

   Lists re-render by replacing their HTML, so CSS alone can't animate them.
   Markup opts in with two attributes:

   data-flip="key"   slides to its new place, plays `.entering` when it is new
                     and leaves a `.leaving` copy behind when it is gone.
   data-carry="key"  transitions from its previous class, style and state.

   Keys inside an open row (`.detail`) only need to be unique in that row. */

const TIMING = { duration: 260, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" };
const CARRIED_ATTRIBUTES = ["class", "style", "aria-expanded", "aria-checked"];

const prefersMotion = () =>
  matchMedia("(prefers-reduced-motion: no-preference)").matches;

const slides = new WeakMap();
const resizes = new WeakMap();

const keyOf = (element, name) =>
  `${element.parentElement.closest(".detail")?.dataset.detailFor ?? ""}/${name}`;

// Closed <details> content still has boxes in browsers with checkVisibility;
// in older ones (Safari before 17.4) it has none.
const isShown = (element) =>
  element.checkVisibility?.() ?? element.getClientRects().length > 0;

// Reads only, so the whole container is laid out once.
function measure(container) {
  const measured = new Map();
  for (const element of container.querySelectorAll("[data-flip]")) {
    if (!isShown(element)) continue;
    const inside = element.parentElement.closest("[data-flip]");
    // A detail belongs to the row above it.
    const owner = element.matches(".detail")
      ? element.previousElementSibling
      : inside;
    measured.set(keyOf(element, element.dataset.flip), {
      element,
      form: element.dataset.form,
      inside,
      owner: owner && keyOf(owner, owner.dataset.flip),
      rect: element.getBoundingClientRect(),
    });
  }
  return measured;
}

// The animation is over (or its tab was hidden), so it must not play again
// when the tab is shown.
for (const type of ["animationend", "animationcancel"]) {
  document.addEventListener(type, (event) => {
    if (!event.pseudoElement) event.target.classList?.remove("entering");
  });
}

// Exits play in a shadow root: to the app what left is gone, so no query, ID,
// label or form can reach a copy. The classes on <html> style the copies too.
const exitStyles = document.querySelector('link[rel="stylesheet"]').cloneNode();
const exits = document.createElement("div");
exits.className = document.documentElement.className;
const exitHost = document.createElement("div");
exitHost.inert = true;
exitHost.setAttribute("aria-hidden", "true");
// <use> only finds symbols in its own tree.
const exitIcons = document
  .querySelector("symbol")
  .parentElement.cloneNode(true);
exitHost.attachShadow({ mode: "open" }).append(exitStyles, exitIcons, exits);
document.body.append(exitHost);

// `place` is where in the page an element that isn't positioned was shown, and
// `travel` how far what it belongs to slides meanwhile.
function playExit(element, place = null, travel = 0) {
  if (!(prefersMotion() && exitStyles.sheet)) return;
  const ghost = element.isConnected ? element.cloneNode(true) : element;
  ghost.hidden = false;
  ghost.classList.remove("entering", "flipping", "flipping-lead");
  ghost.classList.add("leaving");
  if (place)
    Object.assign(ghost.style, { position: "absolute", margin: "0", ...place });
  exits.append(ghost);
  if (Math.abs(travel) >= 1)
    ghost.animate(
      { transform: ["none", `translateY(${travel}px)`] },
      { ...TIMING, fill: "forwards" }
    );
  const remove = () => ghost.remove();
  ghost.addEventListener("animationend", (event) => {
    if (event.target === ghost) remove();
  });
  setTimeout(remove, 400);
}

function carriedAttributes(container) {
  const carried = new Map();
  for (const element of container.querySelectorAll("[data-carry]")) {
    carried.set(
      keyOf(element, element.dataset.carry),
      CARRIED_ATTRIBUTES.map((name) => element.getAttribute(name))
    );
  }
  return carried;
}

function setAttributes(element, values) {
  for (const [index, name] of CARRIED_ATTRIBUTES.entries()) {
    if (values[index] === null) element.removeAttribute(name);
    else if (values[index] !== element.getAttribute(name))
      element.setAttribute(name, values[index]);
  }
}

function transitionFrom(carried, container) {
  const changed = [];
  for (const element of container.querySelectorAll("[data-carry]")) {
    const previous = carried.get(keyOf(element, element.dataset.carry));
    const next = CARRIED_ATTRIBUTES.map((name) => element.getAttribute(name));
    if (!previous || previous.every((value, index) => value === next[index]))
      continue;
    setAttributes(element, previous);
    changed.push([element, next]);
  }
  // Transitions start from the last computed style, so apply the old one.
  if (changed.length) container.getBoundingClientRect();
  for (const [element, next] of changed) setAttributes(element, next);
}

// Takes the detail out of the flow while its height changes: the spacer has
// the final height, so the rows below only have to slide.
function resizeDetail(detail, from, { height, width }) {
  if (Math.abs(height - from) < 1) return;
  const spacer = document.createElement("div");
  spacer.style.height = `${height}px`;
  detail.after(spacer);
  Object.assign(detail.style, {
    position: "absolute",
    width: `${width}px`,
    overflow: "hidden",
  });
  const resize = detail.animate(
    [{ height: `${from}px` }, { height: `${height}px` }],
    TIMING
  );
  const finish = () => {
    if (!resizes.delete(detail)) return;
    resize.cancel();
    spacer.remove();
    Object.assign(detail.style, { position: "", width: "", overflow: "" });
  };
  resizes.set(detail, finish);
  resize.finished.then(finish, finish);
}

function slideFrom(element, offset) {
  // Moving rows are opaque so they slide over the rows they pass.
  element.classList.add("flipping");
  const slide = element.animate(
    [{ transform: `translateY(${offset}px)` }, { transform: "none" }],
    TIMING
  );
  slides.set(element, slide);
  const done = () => {
    if (slides.get(element) !== slide) return;
    slides.delete(element);
    element.classList.remove("flipping", "flipping-lead");
  };
  slide.finished.then(done, done);
}

// Only writes: a read in here would lay the page out again for every row.
function animateChanges(before, after, scroll) {
  const moved = (key) =>
    after.has(key) && before.has(key)
      ? before.get(key).rect.top - after.get(key).rect.top
      : 0;
  const gone = new Set();
  for (const [key, { element, inside, owner, rect }] of before) {
    if (after.has(key)) continue;
    gone.add(element);
    if (gone.has(inside)) continue;
    const place = {
      top: `${rect.top + scroll.y}px`,
      left: `${rect.left + scroll.x}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    };
    playExit(element, place, -moved(owner));
  }
  let lead = null;
  let leadDistance = 0;
  const offsets = new Map();
  const shifts = new Map();
  // Parents come before their children, which move with them and only add the
  // rest of their own way.
  for (const [key, { element, form, inside, owner, rect }] of after) {
    const previous = before.get(key);
    if (previous && element.matches(".detail")) {
      resizeDetail(element, previous.rect.height, rect);
      if (previous.form !== form)
        for (const child of element.children) child.classList.add("entering");
    }
    if (!(previous || element.parentElement.closest(".entering")))
      element.classList.add("entering");
    const shift = shifts.get(inside) ?? 0;
    // A newly opened detail travels with the row it belongs to.
    const opened = element.matches(".detail") ? (offsets.get(owner) ?? 0) : 0;
    const offset = previous ? moved(key) - shift : opened;
    shifts.set(element, shift);
    if (Math.abs(offset) < 1) continue;
    shifts.set(element, shift + offset);
    offsets.set(key, offset);
    slideFrom(element, offset);
    if (Math.abs(offset) > leadDistance) {
      lead = element;
      leadDistance = Math.abs(offset);
    }
  }
  lead?.classList.add("flipping-lead");
}

// `anchor` names a row (its data-flip key) that should stay put on screen;
// the page scrolls to absorb height changes above it.
function renderWithMotion(container, update, { anchor = null } = {}) {
  const anchorTop = () =>
    anchor
      ? container
          .querySelector(`[data-flip="${anchor}"]`)
          ?.getBoundingClientRect().top
      : undefined;
  const topBefore = anchorTop();
  const animate = prefersMotion() && isShown(container);
  const before = animate ? measure(container) : new Map();
  const carried = animate ? carriedAttributes(container) : null;
  // Everything was measured where it is shown; now stop the running motion so
  // the new layout is measured where it really is.
  for (const { element } of before.values()) resizes.get(element)?.();
  update();
  for (const element of container.querySelectorAll("[data-flip]"))
    slides.get(element)?.cancel();
  const topAfter = anchorTop();
  if (topBefore !== undefined && Math.abs(topAfter - topBefore) >= 1)
    window.scrollBy({ top: topAfter - topBefore, behavior: "instant" });
  if (!animate) return;
  transitionFrom(carried, container);
  const after = measure(container);
  animateChanges(before, after, { x: scrollX, y: scrollY });
}

export { playExit, renderWithMotion };
