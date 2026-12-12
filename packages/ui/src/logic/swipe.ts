/*! @zodal/ui logic · SPDX-License-Identifier: Apache-2.0 · Copyright 2026 Thor Whalen */
/**
 * The swipe gesture on a list row, as a pure state machine: no DOM, no timers, no framework.
 *
 * One gesture, two phases, as every platform ships it: a short swipe latches the row open on a few
 * buttons (reveal); a swipe across most of the row arms the side's one default and releasing runs
 * it (full swipe, "execute"); dragging back before releasing cancels. Nothing runs on the way
 * down, so the gesture can always be aborted (WCAG 2.5.2).
 *
 * A renderer feeds it pointer positions ({@link swipeStart}, {@link swipeMove}, {@link swipeEnd})
 * and draws what it returns: `offset` is how far the row's content has moved, in pixels, positive
 * when the leading side is revealed; `armed` says the default will run on release. The renderer
 * owns `touch-action: pan-y`, pointer capture and the click it must swallow after a drag.
 *
 * Swipe is a shortcut. WCAG 2.5.1 and 2.5.7 require every action it reaches to have a path with
 * no gesture: a visible menu button on each row, and keys. The numbers below come from shipped
 * open-source defaults (Ionic, Framework7, Wear OS), not from a study; they are settings.
 * Research: `docs/research/swipe-labels/`.
 */

/** The side of a row a swipe reveals: `leading` is where text starts, `trailing` where it ends. */
export type SwipeSide = 'leading' | 'trailing';

/** The gesture's numbers. Distances in CSS pixels, ratios of a width, velocity in pixels per millisecond. */
export interface SwipeSettings {
  /** Travel before the gesture is a swipe or a scroll. Below it, the press is a tap. */
  slop: number;
  /** A swipe never starts this close to the screen's side edges: the browser's back gesture lives there. */
  edgeGuard: number;
  /** How much of the finger's travel the row follows once past its buttons when no full swipe is offered. */
  elastic: number;
  /** Released past this share of the buttons' width, the row latches open. */
  openRatio: number;
  /** Past this share of the row's width, the side's default is armed. */
  commitRatio: number;
  /** A release faster than this opens (or closes) the row whatever the distance. */
  flingVelocity: number;
  /** A horizontal move must exceed the vertical one by this factor to be a swipe, else the page scrolls. */
  directionBias: number;
  /** The weight of the newest sample in the running speed, 0 to 1: higher follows the finger more closely. */
  velocitySmoothing: number;
  /** A full swipe arms at least this far past the side's buttons, so a narrow row never commits while they are only being revealed. */
  commitMargin: number;
  /** A release counts as a fling only this soon (ms) after the last move: speed from before a pause is forgotten. */
  flingWindow: number;
}

/** Defaults from Ionic (slop-like threshold, edge guard, elastic, velocity) and Wear OS (commit at 75%). */
export const DEFAULT_SWIPE_SETTINGS: SwipeSettings = Object.freeze({
  slop: 10,
  edgeGuard: 15,
  elastic: 0.55,
  openRatio: 0.5,
  commitRatio: 0.75,
  flingVelocity: 0.3,
  directionBias: 1.2,
  velocitySmoothing: 0.6,
  commitMargin: 24,
  flingWindow: 100,
});

/** Fill in the settings a caller left out. */
export function resolveSwipeSettings(settings?: Partial<SwipeSettings>): SwipeSettings {
  const out: SwipeSettings = { ...DEFAULT_SWIPE_SETTINGS };
  // A key passed as undefined keeps its default: `{ commitRatio: undefined }` must not switch the commit off.
  for (const [key, value] of Object.entries(settings ?? {})) {
    if (typeof value === 'number' && Number.isFinite(value)) out[key as keyof SwipeSettings] = value;
  }
  return out;
}

/** What the machine needs to know about the row, measured by the renderer when the press starts. */
export interface SwipeGeometry {
  /** The row's width. */
  rowWidth: number;
  /** The width of the buttons on each side; 0 when the side has none. */
  leadingWidth: number;
  trailingWidth: number;
  /** Does a full swipe run the side's default? */
  fullSwipe?: { leading?: boolean; trailing?: boolean };
  /** The viewport's width, for the edge guard. Omit to switch the guard off. */
  viewportWidth?: number;
  /** True when text runs right to left: leading is then on the right. */
  rtl?: boolean;
}

/** A pointer position with its time in milliseconds. */
export interface SwipePoint {
  x: number;
  y: number;
  t: number;
}

/**
 * - `idle`: closed, nothing pressed;
 * - `pending`: pressed, not yet a swipe or a scroll;
 * - `dragging`: following the finger;
 * - `scrolling`: the press became a vertical scroll, ignored until release;
 * - `open`: latched open on a side's buttons.
 */
export type SwipePhase = 'idle' | 'pending' | 'dragging' | 'scrolling' | 'open';

/** The machine's state. Treat it as opaque beyond `phase`, `offset`, `side` and `armed`. */
export interface SwipeState {
  phase: SwipePhase;
  /** How far the content has moved: positive reveals the leading side, negative the trailing. */
  offset: number;
  /** The side being revealed, or null when closed. */
  side: SwipeSide | null;
  /** True while releasing would run the side's default. */
  armed: boolean;
  /** The offset when the press began (the open position, when the row was open). */
  restOffset: number;
  start: SwipePoint | null;
  last: SwipePoint | null;
  /** Smoothed horizontal velocity, in the offset's direction. */
  velocity: number;
}

/** What a release did. `tap` means the press never became a swipe: the renderer lets the click through. */
export type SwipeOutcome = 'none' | 'tap' | 'open' | 'close' | 'commit';

/** A closed row. */
export const SWIPE_IDLE: SwipeState = Object.freeze({
  phase: 'idle',
  offset: 0,
  side: null,
  armed: false,
  restOffset: 0,
  start: null,
  last: null,
  velocity: 0,
});

function sideOf(offset: number): SwipeSide | null {
  return offset > 0 ? 'leading' : offset < 0 ? 'trailing' : null;
}

function widthOf(side: SwipeSide, geometry: SwipeGeometry): number {
  return side === 'leading' ? geometry.leadingWidth : geometry.trailingWidth;
}

function fullSwipeOn(side: SwipeSide, geometry: SwipeGeometry): boolean {
  return geometry.fullSwipe?.[side] === true && widthOf(side, geometry) > 0;
}

/** The row latched open on a side: what a key or a menu sets without a gesture. */
export function swipeOpen(side: SwipeSide, geometry: SwipeGeometry): SwipeState {
  const width = widthOf(side, geometry);
  if (width <= 0) return SWIPE_IDLE;
  const offset = side === 'leading' ? width : -width;
  return { ...SWIPE_IDLE, phase: 'open', offset, side, restOffset: offset };
}

/** The row closed. */
export function swipeClose(): SwipeState {
  return SWIPE_IDLE;
}

/**
 * A press began. Returns the state unchanged when the press is in the edge guard, so the
 * renderer can tell by `phase === 'pending'` whether to follow the pointer.
 */
export function swipeStart(
  state: SwipeState,
  point: SwipePoint,
  geometry: SwipeGeometry,
  settings: SwipeSettings = DEFAULT_SWIPE_SETTINGS,
): SwipeState {
  if (geometry.viewportWidth !== undefined && settings.edgeGuard > 0) {
    if (point.x < settings.edgeGuard || point.x > geometry.viewportWidth - settings.edgeGuard) return state;
  }
  const rest = state.phase === 'open' ? state.offset : 0;
  return { ...state, phase: 'pending', offset: rest, side: sideOf(rest), armed: false, restOffset: rest, start: point, last: point, velocity: 0 };
}

/** The pointer moved. */
export function swipeMove(
  state: SwipeState,
  point: SwipePoint,
  geometry: SwipeGeometry,
  settings: SwipeSettings = DEFAULT_SWIPE_SETTINGS,
): SwipeState {
  if (!state.start || (state.phase !== 'pending' && state.phase !== 'dragging')) return state;
  const sign = geometry.rtl ? -1 : 1;
  const dx = (point.x - state.start.x) * sign;
  const dy = point.y - state.start.y;
  let phase: SwipePhase = state.phase;
  if (phase === 'pending') {
    if (Math.abs(dx) < settings.slop && Math.abs(dy) < settings.slop) return { ...state, last: point };
    if (Math.abs(dx) < Math.abs(dy) * settings.directionBias) {
      return { ...state, phase: 'scrolling', last: point };
    }
    phase = 'dragging';
  }
  // Take the slop out of the travel so the row does not jump when the swipe is recognised.
  const travel = dx - Math.sign(dx) * Math.min(settings.slop, Math.abs(dx));
  const raw = state.restOffset + travel;
  const side = sideOf(raw);
  let offset = 0;
  let armed = false;
  if (side) {
    const width = widthOf(side, geometry);
    const size = Math.abs(raw);
    if (width <= 0) {
      offset = 0;
    } else if (fullSwipeOn(side, geometry)) {
      offset = Math.min(size, geometry.rowWidth);
      armed = offset >= commitPoint(width, geometry, settings);
    } else {
      offset = size <= width ? size : width + (size - width) * settings.elastic;
    }
    if (side === 'trailing') offset = -offset;
  }
  const dt = state.last ? Math.max(1, point.t - state.last.t) : 1;
  const step = state.last ? ((point.x - state.last.x) * sign) / dt : 0;
  const velocity = state.velocity * (1 - settings.velocitySmoothing) + step * settings.velocitySmoothing;
  return { ...state, phase, offset, side: sideOf(offset), armed, last: point, velocity };
}

/** Where a full swipe arms: a share of the row, and never before the side's buttons are well past. */
function commitPoint(width: number, geometry: SwipeGeometry, settings: SwipeSettings): number {
  return Math.max(geometry.rowWidth * settings.commitRatio, Math.min(width + settings.commitMargin, geometry.rowWidth));
}

/**
 * The pointer was released: where the row settles and what, if anything, to run. Pass the
 * release's time (`at`, ms) so that speed from before a pause does not count as a fling.
 */
export function swipeEnd(
  state: SwipeState,
  geometry: SwipeGeometry,
  settings: SwipeSettings = DEFAULT_SWIPE_SETTINGS,
  at?: number,
): { state: SwipeState; outcome: SwipeOutcome; side: SwipeSide | null } {
  if (state.phase === 'pending') {
    const rest = state.restOffset === 0 ? SWIPE_IDLE : { ...SWIPE_IDLE, phase: 'open' as const, offset: state.restOffset, side: sideOf(state.restOffset), restOffset: state.restOffset };
    return { state: rest, outcome: 'tap', side: rest.side };
  }
  if (state.phase === 'scrolling') {
    const rest = state.restOffset === 0 ? SWIPE_IDLE : { ...SWIPE_IDLE, phase: 'open' as const, offset: state.restOffset, side: sideOf(state.restOffset), restOffset: state.restOffset };
    return { state: rest, outcome: 'none', side: rest.side };
  }
  if (state.phase !== 'dragging') return { state, outcome: 'none', side: state.side };
  const side = state.side;
  if (!side) return { state: SWIPE_IDLE, outcome: 'close', side: null };
  if (state.armed) return { state: SWIPE_IDLE, outcome: 'commit', side };
  const width = widthOf(side, geometry);
  const size = Math.abs(state.offset);
  const stale = at !== undefined && state.last !== null && at - state.last.t > settings.flingWindow;
  const speed = stale ? 0 : state.velocity;
  const outward = side === 'leading' ? speed : -speed;
  let opens = size >= width * settings.openRatio;
  if (outward >= settings.flingVelocity && size > settings.slop) opens = true;
  if (outward <= -settings.flingVelocity) opens = false;
  return opens
    ? { state: swipeOpen(side, geometry), outcome: 'open', side }
    : { state: SWIPE_IDLE, outcome: 'close', side };
}

/** The gesture was interrupted (the pointer was taken away): back to where the row rested. */
export function swipeCancel(state: SwipeState): SwipeState {
  if (state.restOffset === 0) return SWIPE_IDLE;
  return { ...SWIPE_IDLE, phase: 'open', offset: state.restOffset, side: sideOf(state.restOffset), restOffset: state.restOffset };
}

/** How far toward the commit point the drag is, 0 to 1: for stretching the default button. */
export function swipeProgress(state: SwipeState, geometry: SwipeGeometry, settings: SwipeSettings = DEFAULT_SWIPE_SETTINGS): number {
  const side = state.side;
  const reach = side ? commitPoint(widthOf(side, geometry), geometry, settings) : geometry.rowWidth * settings.commitRatio;
  return reach <= 0 ? 0 : Math.min(1, Math.abs(state.offset) / reach);
}
