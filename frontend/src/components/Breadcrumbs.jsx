import React, { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation } from "react-router-dom";
import { breadcrumbFor, titleForTrail } from "../config/tools";
import { NARROW, useMediaQuery } from "../hooks/useMediaQuery";
import homeIcon from "/icons/JJ_Icon_Home_RGB.svg";
import chevronLeft from "/icons/JJ_Icon_Chevron_Left.svg";

// Deeper levels a page knows but the URL can't name on its own (a table's
// display name, say). Set by the page, cleared when it unmounts.
// One object across hot reloads in development, or the provider and its users
// end up with different contexts ("must be used within"). Builds have no import.meta.hot.
const ExtraContext = import.meta.hot?.data.ExtraContext ?? createContext(null);
if (import.meta.hot) import.meta.hot.data.ExtraContext = ExtraContext;

export const BreadcrumbProvider = ({ children }) => {
  const [extra, setExtra] = useState(null);
  const [slots, setSlots] = useState({ lead: null, end: null });
  const value = useMemo(() => ({ extra, setExtra, slots, setSlots }), [extra, slots]);
  return <ExtraContext.Provider value={value}>{children}</ExtraContext.Provider>;
};

// Levels a page knows but the URL can't name (a table's display name, say).
// steps: [{ label, to, onSelect? }]; the last one is the current page and
// needs no `to`. `onSelect` runs instead of a plain navigation (the page keeps
// its audit logging); `to` stays as the real href so open-in-new-tab works.
// after: keep the URL's trail only up to this level ('tool', or a trail param
// such as 'check') and put these steps after it, for a page that shows
// something other than what the rest of the URL says. Default: keep it all.
// Pass a memoized array, or null for none.
export const useBreadcrumbExtra = (steps, { after = null } = {}) => {
  const ctx = useContext(ExtraContext);
  const setExtra = ctx?.setExtra;
  const { pathname } = useLocation();
  useEffect(() => {
    if (!setExtra) return undefined;
    // Tagged with the page's path, so a page being left never lends its
    // levels to the next one for the frame before this cleanup runs.
    setExtra(steps && steps.length ? { steps, after, pathname } : null);
    return () => setExtra(null);
  }, [setExtra, steps, after, pathname]);
};

// Lets a page put its own header into the breadcrumb bar instead of a second
// bar under it. at="lead": right after the trail (a status pill, say).
// at="end": the bar's right edge (the page's buttons). Rendered through a
// portal, so the children keep the page's state, handlers and context.
// Lead content marked data-bc-center sits in the middle of the bar while
// there's room; it moves back next to the trail when the trail needs it.
export const BreadcrumbSlot = ({ at = "end", children }) => {
  const el = useContext(ExtraContext)?.slots?.[at];
  return el ? createPortal(children, el) : null;
};

// A step with a short name (Data Quality Engine → DQE) shows it when the
// trail doesn't fit (.bc-shorten): the CSS swaps the full name for it.
const Label = ({ step }) => (
  <span className="bc-txt" data-short={step.short || undefined}>
    {step.short ? <span className="bc-full">{step.label}</span> : step.label}
  </span>
);

const Icon = ({ src, className = "" }) => (
  <span className={`bc-ic ${className}`} style={{ "--icon": `url("${src}")` }} aria-hidden="true" />
);

// The light sweeping across the current step. Each sweep is its own short
// animation started on a timer, so nothing runs between sweeps (an endless
// CSS animation keeps the compositor ticking on every page, which a GPU-less
// cloud PC pays for in CPU). Skipped while the tab is hidden or with the
// Reduce motion setting on.
const SHEEN_FIRST = 1200;
const SHEEN_EVERY = 4500;
const SHEEN_FRAMES = [{ transform: "translateX(-120%)" }, { transform: "translateX(120%)" }];
const SHEEN_TIMING = { duration: 1575, easing: "cubic-bezier(.4,0,.2,1)", pseudoElement: "::after" };

const useSheen = (ref) => {
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof el.animate !== "function") return undefined;
    let every = 0;
    const sweep = () => {
      if (document.hidden || document.documentElement.classList.contains("reduce-motion")) return;
      try { el.animate(SHEEN_FRAMES, SHEEN_TIMING); } catch { /* no pseudo-element animation support: the step stays still */ }
    };
    const first = setTimeout(() => { sweep(); every = setInterval(sweep, SHEEN_EVERY); }, SHEEN_FIRST);
    return () => { clearTimeout(first); clearInterval(every); };
  }, [ref]);
};

const Current = ({ step }) => {
  const ref = useRef(null);
  useSheen(ref);
  return (
    <span ref={ref} className={`bc-step bc-cur${step.home ? " bc-home-cur" : ""}`} aria-current="page" data-bc-tip={step.label}>
      {step.home && <Icon src={homeIcon} />}
      <Label step={step} />
    </span>
  );
};

// A plain left click runs the page's own handler; modified clicks fall
// through to the href (new tab, new window).
const selectHandler = (step, after) => (e) => {
  if (step.onSelect && !(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) && e.button === 0) {
    e.preventDefault();
    step.onSelect();
  }
  after?.();
};

const Step = ({ step }) => {
  if (!step.to) return <Current step={step} />;
  if (step.home) {
    return (
      <Link className="bc-step bc-link bc-home" to={step.to} data-bc-tip="GRA-SmartHub dashboard" data-bc-tip-always="" aria-label="GRA-SmartHub dashboard">
        <Icon src={homeIcon} />
        <span className="bc-txt bc-home-lbl">{step.label}</span>
      </Link>
    );
  }
  return (
    <Link className="bc-step bc-link" to={step.to} data-bc-tip={step.label} aria-label={step.short ? step.label : undefined} onClick={step.onSelect ? selectHandler(step) : undefined}>
      <Label step={step} />
    </Link>
  );
};

// Our own tooltip for the bar, in place of the browser's: that one can't be
// styled and lands wherever the OS puts it. Shown under the step, kept inside
// the content column (never under the sidebar or past the window edge). A
// step's label only gets a tip when it's cut off; the home and back buttons
// (data-bc-tip-always) always say where they go.
const TIP_DELAY = 350;
const tipTarget = (el) => {
  const t = el?.closest?.("[data-bc-tip]");
  if (!t) return null;
  if (t.hasAttribute("data-bc-tip-always")) return t;
  // Showing the short name: the tip gives the full one.
  const full = t.querySelector(".bc-full");
  if (full && !full.getClientRects().length) return t;
  const txt = t.querySelector(".bc-txt");
  return txt && txt.scrollWidth > txt.clientWidth + 1 ? t : null;
};

const useBarTip = (navRef) => {
  const [tip, setTip] = useState(null);
  const { pathname, search } = useLocation();
  useEffect(() => { setTip(null); }, [pathname, search]);
  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return undefined;
    let timer = 0;
    let shownFor = null;
    const hide = () => { clearTimeout(timer); shownFor = null; setTip(null); };
    const show = (t, now) => {
      clearTimeout(timer);
      if (t === shownFor) return;
      const open = () => { shownFor = t; setTip({ text: t.getAttribute("data-bc-tip"), rect: t.getBoundingClientRect(), area: (nav.parentElement || document.body).getBoundingClientRect() }); };
      if (now) open(); else timer = setTimeout(open, TIP_DELAY);
    };
    const over = (e) => { const t = tipTarget(e.target); if (t) show(t, !!shownFor); else hide(); };
    const leave = (e) => { if (!nav.contains(e.relatedTarget)) hide(); };
    const focus = (e) => { const t = tipTarget(e.target); if (t && e.target.matches(":focus-visible")) show(t, true); };
    nav.addEventListener("pointerover", over);
    nav.addEventListener("pointerleave", leave);
    nav.addEventListener("pointerdown", hide);
    nav.addEventListener("focusin", focus);
    nav.addEventListener("focusout", hide);
    window.addEventListener("scroll", hide, true);
    return () => {
      clearTimeout(timer);
      nav.removeEventListener("pointerover", over);
      nav.removeEventListener("pointerleave", leave);
      nav.removeEventListener("pointerdown", hide);
      nav.removeEventListener("focusin", focus);
      nav.removeEventListener("focusout", hide);
      window.removeEventListener("scroll", hide, true);
    };
  }, [navRef]);
  return tip;
};

const BarTip = ({ tip }) => {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { rect, area } = tip;
    const minX = Math.max(area.left, 0) + 8;
    const maxX = Math.min(area.right, window.innerWidth) - 8;
    el.style.maxWidth = `${Math.max(120, maxX - minX)}px`;
    const w = el.offsetWidth;
    const left = Math.max(minX, Math.min(maxX - w, rect.left + rect.width / 2 - w / 2));
    el.style.left = `${left}px`;
    el.style.top = `${rect.bottom + 8}px`;
    el.classList.add("show");
  }, [tip]);
  return createPortal(<div ref={ref} className="bc-tip" role="tooltip">{tip.text}</div>, document.body);
};

// Hidden middle levels, opened from the "…" step.
const MoreMenu = ({ id, steps, anchor, onClose }) => {
  const ref = useRef(null);
  const [pos, setPos] = useState(null);

  useLayoutEffect(() => {
    const r = anchor.getBoundingClientRect();
    const w = ref.current.offsetWidth;
    setPos({ top: r.bottom + 6, left: Math.max(12, Math.min(r.left, window.innerWidth - w - 12)) });
    ref.current.querySelector("a")?.focus();
  }, [anchor]);

  useEffect(() => {
    const onDown = (e) => {
      if (!ref.current?.contains(e.target) && !anchor.contains(e.target)) onClose(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); onClose(true); return; }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const links = [...ref.current.querySelectorAll("a")];
      const i = links.indexOf(document.activeElement);
      links[(i + (e.key === "ArrowDown" ? 1 : -1) + links.length) % links.length]?.focus();
      e.preventDefault();
    };
    const onResize = () => onClose(false);
    // The page moving under a fixed menu detaches it; scrolling the menu itself doesn't.
    const onScroll = (e) => { if (!(e.target instanceof Node) || !ref.current?.contains(e.target)) onClose(false); };
    const onFocusOut = (e) => {
      const to = e.relatedTarget;
      if (to && !ref.current?.contains(to) && !anchor.contains(to)) onClose(false);
    };
    const menu = ref.current;
    menu.addEventListener("focusout", onFocusOut);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      menu.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [anchor, onClose]);

  return (
    <div
      ref={ref}
      id={id}
      className="bc-menu"
      role="menu"
      style={pos ? { top: pos.top, left: pos.left } : { visibility: "hidden" }}
    >
      {steps.map((s) => (
        <Link
          key={`${s.label}-${s.to}`}
          role="menuitem"
          to={s.to}
          onClick={selectHandler(s, () => onClose(false))}
        >
          <i aria-hidden="true" />
          <span>{s.label}</span>
        </Link>
      ))}
    </div>
  );
};

// The portal-wide breadcrumb. Inside the app layout it reads the URL (and any
// levels the page added); a page outside the layout passes `steps` itself.
// `below` = it sits under another bar (the phone top bar).
// `inline` = it sits inside another bar (the dashboard header), without its own.
const Breadcrumbs = ({ steps: given, below = false, inline = false }) => {
  const location = useLocation();
  const ctx = useContext(ExtraContext);
  const extra = ctx?.extra?.pathname === location.pathname ? ctx.extra : null;
  // Only the portal-wide bar takes page slots; a bar a page draws itself doesn't.
  const setSlots = given ? null : ctx?.setSlots;
  const leadRef = useCallback((el) => setSlots?.((s) => (s.lead === el ? s : { ...s, lead: el })), [setSlots]);
  const endRef = useCallback((el) => setSlots?.((s) => (s.end === el ? s : { ...s, end: el })), [setSlots]);
  const narrow = useMediaQuery(NARROW);
  const menuId = useId();

  const steps = useMemo(() => {
    if (given) return given;
    const full = breadcrumbFor(location.pathname, location.search);
    if (!extra) return full;
    const cut = extra.after ? full.findIndex((s) => s.param === extra.after) : -1;
    const base = cut >= 0 ? full.slice(0, cut + 1) : full;
    // The kept trail's last level becomes a link once the page adds levels under it.
    const head = base.map((s, i) => (i === base.length - 1
      ? { ...s, to: s.to || s.self || `${location.pathname}${location.search}` }
      : s));
    const tail = extra.steps.map((s, i) => (i === extra.steps.length - 1 ? { label: s.label } : s));
    return [...head, ...tail];
  }, [given, extra, location.pathname, location.search]);

  // What the fit depends on: the names on screen, not the links behind them.
  // A filter typed on the page changes the URL (and the links) every
  // keystroke; measuring the bar again for each one forced a full layout.
  const fitSig = steps.map((s) => `${s.label}|${s.short || ""}|${s.to ? 1 : 0}`).join(">");

  // The browser tab title follows the trail on every page.
  const title = titleForTrail(steps);
  useEffect(() => { document.title = title; }, [title]);

  // Make the trail fit: first switch to short names (Data Quality Engine →
  // DQE), then fold middle levels. Home, the parent and the current page
  // always stay; the current page's name truncates last.
  const maxHidden = Math.max(0, steps.length - 3);
  const baseHidden = narrow ? maxHidden : 0;
  const canShorten = steps.some((s) => s.short);
  const [hidden, setHidden] = useState(baseHidden);
  const [shorten, setShorten] = useState(false);
  const [center, setCenter] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [fitKey, setFitKey] = useState(0);
  const olRef = useRef(null);
  const navRef = useRef(null);

  useLayoutEffect(() => {
    setHidden(baseHidden);
    setShorten(false);
    setWrap(false);
    setCenter(!narrow && !!navRef.current?.querySelector(".bc-lead [data-bc-center]"));
  }, [fitSig, baseHidden, narrow, fitKey]);

  useLayoutEffect(() => {
    const ol = olRef.current;
    if (!ol) return;
    // Tight: the trail spills over, or the current page's name is squeezed
    // (cut off below its own max width; a very long name past that is fine).
    const cur = ol.querySelector(".bc-last .bc-txt");
    const squeezed = cur && cur.scrollWidth > cur.clientWidth + 1
      && cur.clientWidth < (parseFloat(getComputedStyle(cur).maxWidth) || Infinity) - 1;
    // Centered lead content must clear the trail and the end slot.
    let crowded = false;
    if (center) {
      const lead = navRef.current?.querySelector(".bc-lead")?.getBoundingClientRect();
      const end = navRef.current?.querySelector(".bc-end")?.getBoundingClientRect();
      const GAP = 16;
      crowded = !!lead && (ol.getBoundingClientRect().right + GAP > lead.left || (!!end?.width && lead.right + GAP > end.left));
    }
    const nav = navRef.current;
    const tight = ol.scrollWidth > ol.clientWidth + 1 || squeezed || crowded
      || (!wrap && !!nav && nav.scrollWidth > nav.clientWidth + 1);
    // A step cut off at its own max width (small screens cap each step) has
    // its short name to show instead.
    if (!tight && canShorten && !shorten
      && [...ol.querySelectorAll(".bc-txt[data-short]")].some((t) => t.scrollWidth > t.clientWidth + 1)) {
      setShorten(true);
      return;
    }
    if (!tight) return;
    // Give the trail room in this order: uncenter, short names, fold levels,
    // then put the page's controls on a row of their own (phones).
    if (center) setCenter(false);
    else if (canShorten && !shorten) setShorten(true);
    else if (hidden < maxHidden) setHidden((h) => Math.min(maxHidden, h + 1));
    else if (!wrap && nav?.querySelector(".bc-lead > *, .bc-end > *")) setWrap(true);
  }, [hidden, maxHidden, fitSig, fitKey, shorten, canShorten, center, wrap]);

  // The <ol> remounts on every page, so watch the bar itself, and the page's
  // header slots (they fill in after the trail), for width changes. Refit
  // once the width settles: while the sidebar animates the bar changes width
  // every frame, and measuring each one forces extra layouts.
  useEffect(() => {
    const nav = navRef.current;
    if (!nav || typeof ResizeObserver === "undefined") return undefined;
    const slots = [...nav.querySelectorAll(".bc-lead, .bc-end")];
    const room = () => nav.clientWidth - slots.reduce((sum, el) => sum + el.offsetWidth, 0);
    let settle = 0;
    let lastRoom = room();
    let alive = true;
    const ro = new ResizeObserver(() => {
      const now = room();
      if (now === lastRoom) return;
      lastRoom = now;
      clearTimeout(settle);
      settle = setTimeout(() => setFitKey((k) => k + 1), 120);
    });
    ro.observe(nav);
    slots.forEach((el) => ro.observe(el));
    document.fonts?.ready.then(() => { if (alive) setFitKey((k) => k + 1); });
    return () => { alive = false; ro.disconnect(); clearTimeout(settle); };
  }, []);

  const tip = useBarTip(navRef);

  const [menuAnchor, setMenuAnchor] = useState(null);
  const moreRef = useRef(null);
  const closeMenu = useCallback((refocus) => {
    setMenuAnchor(null);
    if (refocus) moreRef.current?.focus();
  }, []);
  useEffect(() => { setMenuAnchor(null); }, [location.pathname, location.search]);

  const last = steps.length - 1;
  const parent = last > 0 ? steps[last - 1] : null;
  // Clamped: for the one render before the reset effect runs, `hidden` can
  // still belong to the previous, longer trail.
  const fold = Math.min(hidden, maxHidden);
  const folded = fold > 0 ? steps.slice(1, 1 + fold) : [];

  const items = [];
  steps.forEach((step, i) => {
    if (fold > 0 && i >= 1 && i < 1 + fold) {
      if (i === 1) {
        items.push(
          <li key="more" style={{ "--i": items.length }}>
            <button
              ref={moreRef}
              type="button"
              className="bc-step bc-more"
              aria-haspopup="menu"
              aria-expanded={!!menuAnchor}
              aria-controls={menuAnchor ? menuId : undefined}
              aria-label={`Show ${fold} more level${fold > 1 ? "s" : ""}`}
              data-bc-tip={folded.map((f) => f.label).join(" › ")}
              data-bc-tip-always=""
              onClick={(e) => (menuAnchor ? closeMenu(false) : setMenuAnchor(e.currentTarget))}
            >
              <span aria-hidden="true">…</span>
            </button>
          </li>,
        );
      }
      return;
    }
    items.push(
      <li key={`${i}-${step.label}`} className={i === last ? "bc-last" : undefined} style={{ "--i": items.length }}>
        <Step step={step} />
      </li>,
    );
  });

  return (
    <nav ref={navRef} className={`bc${below ? " bc-below" : ""}${inline ? " bc-inline" : ""}${shorten ? " bc-shorten" : ""}${wrap ? " bc-wrap" : ""}`} aria-label="Breadcrumb">
      {parent?.to && (
        <Link
          className="bc-back"
          to={parent.to}
          onClick={parent.onSelect ? selectHandler(parent) : undefined}
          aria-label={`Back to ${parent.label}`}
          data-bc-tip={`Back to ${parent.label}`}
          data-bc-tip-always=""
        >
          <Icon src={chevronLeft} />
        </Link>
      )}
      {/* Keyed on the trail itself, so the entrance plays when the trail changes,
          not on a refit or a query change that keeps the same trail (a filter, say) */}
      <ol ref={olRef} key={`${location.pathname}|${steps.map((s) => s.label).join("|")}`}>
        {items}
      </ol>
      {setSlots && <div ref={leadRef} className={`bc-lead${center ? " bc-center" : ""}`} />}
      {setSlots && <div ref={endRef} className="bc-end" />}
      {menuAnchor && folded.length > 0 && (
        <MoreMenu id={menuId} steps={folded} anchor={menuAnchor} onClose={closeMenu} />
      )}
      {tip && !menuAnchor && <BarTip tip={tip} />}
    </nav>
  );
};

export default Breadcrumbs;
