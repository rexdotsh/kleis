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

function flipElements(container) {
  const elements = new Map();
  for (const element of container.querySelectorAll("[data-flip]")) {
    if (element.checkVisibility())
      elements.set(keyOf(element, element.dataset.flip), element);
  }
  return elements;
}

// The animation is over (or its tab was hidden), so it must not play again
// when the tab is shown.
for (const type of ["animationend", "animationcancel"]) {
  document.addEventListener(type, (event) => {
    if (!event.pseudoElement) event.target.classList?.remove("entering");
  });
}

// The element itself disappears at once and the app relies on that, so a copy
// plays the exit. `rect` is where an element that isn't positioned was shown,
// and `travel` how far what it belongs to slides meanwhile.
function playExit(element, rect = null, travel = 0) {
  if (!prefersMotion()) return;
  const ghost = element.isConnected ? element.cloneNode(true) : element;
  for (const node of [ghost, ...ghost.querySelectorAll("[id]")])
    node.removeAttribute("id");
  ghost.hidden = false;
  ghost.inert = true;
  ghost.setAttribute("aria-hidden", "true");
  ghost.classList.remove("entering", "flipping", "flipping-lead");
  ghost.classList.add("leaving");
  if (rect) {
    Object.assign(ghost.style, {
      position: "absolute",
      top: `${rect.top + scrollY}px`,
      left: `${rect.left + scrollX}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      margin: "0",
    });
  }
  document.body.append(ghost);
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
function resizeDetail(detail, from) {
  const { height, width } = detail.getBoundingClientRect();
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

function animateChanges(before, after) {
  const gone = new Set();
  for (const [key, { element, inside, owner, rect }] of before) {
    if (after.has(key)) continue;
    gone.add(element);
    if (gone.has(inside)) continue;
    const top = after.get(owner)?.getBoundingClientRect().top;
    playExit(element, rect, top ? top - before.get(owner).rect.top : 0);
  }
  for (const [key, element] of after) {
    const previous = before.get(key);
    if (!(previous && element.matches(".detail"))) continue;
    resizeDetail(element, previous.rect.height);
    if (previous.form === element.dataset.form) continue;
    for (const child of element.children) child.classList.add("entering");
  }
  let lead = null;
  let leadDistance = 0;
  const offsets = new Map();
  // Parents come before their children, which are measured with the parent's
  // slide applied and only add their own.
  for (const [key, element] of after) {
    const previous = before.get(key);
    if (!(previous || element.parentElement.closest(".entering")))
      element.classList.add("entering");
    // A newly opened detail travels with the row it belongs to.
    const offset = previous
      ? previous.rect.top - element.getBoundingClientRect().top
      : (offsets.get(element.previousElementSibling) ?? 0);
    if (Math.abs(offset) < 1) continue;
    offsets.set(element, offset);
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
  const animate = prefersMotion() && container.checkVisibility();
  const before = new Map();
  let carried = null;
  if (animate) {
    for (const [key, element] of flipElements(container)) {
      const inside = element.parentElement.closest("[data-flip]");
      // A detail belongs to the row above it.
      const owner = element.matches(".detail")
        ? element.previousElementSibling
        : inside;
      before.set(key, {
        element,
        form: element.dataset.form,
        inside,
        owner: owner && keyOf(owner, owner.dataset.flip),
        rect: element.getBoundingClientRect(),
      });
    }
    carried = carriedAttributes(container);
  }
  // Everything was measured where it is shown; now stop the running motion so
  // the new layout is measured where it really is.
  for (const detail of container.querySelectorAll(".detail"))
    resizes.get(detail)?.();
  update();
  const topAfter = anchorTop();
  if (topBefore !== undefined && Math.abs(topAfter - topBefore) >= 1)
    window.scrollBy({ top: topAfter - topBefore, behavior: "instant" });
  if (!animate) return;
  transitionFrom(carried, container);
  const after = flipElements(container);
  for (const element of after.values()) slides.get(element)?.cancel();
  animateChanges(before, after);
}

export { playExit, renderWithMotion };
