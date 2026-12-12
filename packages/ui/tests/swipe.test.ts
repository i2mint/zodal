import { describe, it, expect } from 'vitest';
import {
  DEFAULT_SWIPE_SETTINGS as D,
  SWIPE_IDLE,
  resolveSwipeSettings,
  swipeCancel,
  swipeEnd,
  swipeMove,
  swipeOpen,
  swipeProgress,
  swipeStart,
  type SwipeGeometry,
  type SwipeState,
} from '../src/logic.js';

const G: SwipeGeometry = {
  rowWidth: 360,
  leadingWidth: 160,
  trailingWidth: 200,
  fullSwipe: { leading: true, trailing: true },
  viewportWidth: 390,
};

/** Press at x=200 and move through the given x positions, 16 ms apart. */
function drag(xs: number[], from: SwipeState = SWIPE_IDLE, geometry = G, y = 0): SwipeState {
  let state = swipeStart(from, { x: 200, y: 100, t: 0 }, geometry);
  xs.forEach((x, i) => { state = swipeMove(state, { x, y: 100 + y, t: (i + 1) * 16 }, geometry); });
  return state;
}

describe('recognising the gesture', () => {
  it('stays a tap below the slop', () => {
    const state = drag([195, 204]);
    expect(state.phase).toBe('pending');
    expect(swipeEnd(state, G)).toMatchObject({ outcome: 'tap', state: { phase: 'idle', offset: 0 } });
  });

  it('gives a mostly vertical move to the page', () => {
    let state = swipeStart(SWIPE_IDLE, { x: 200, y: 100, t: 0 }, G);
    state = swipeMove(state, { x: 188, y: 125, t: 16 }, G);
    expect(state.phase).toBe('scrolling');
    state = swipeMove(state, { x: 60, y: 130, t: 32 }, G);
    expect(state.offset).toBe(0);
    expect(swipeEnd(state, G).outcome).toBe('none');
  });

  it('never starts in the edge guard, where the browser\'s back gesture lives', () => {
    expect(swipeStart(SWIPE_IDLE, { x: 8, y: 0, t: 0 }, G).phase).toBe('idle');
    expect(swipeStart(SWIPE_IDLE, { x: 384, y: 0, t: 0 }, G).phase).toBe('idle');
    expect(swipeStart(SWIPE_IDLE, { x: 8, y: 0, t: 0 }, { ...G, viewportWidth: undefined }).phase).toBe('pending');
  });

  it('follows the finger without a jump once the slop is passed', () => {
    const state = drag([160]);
    expect(state.phase).toBe('dragging');
    expect(state.offset).toBe(-(40 - D.slop));
    expect(state.side).toBe('trailing');
  });
});

describe('reveal', () => {
  it('latches open when released past half the buttons, slowly', () => {
    const state = drag([150, 100, 80, 79, 79, 79]);
    const end = swipeEnd(state, G);
    expect(end.outcome).toBe('open');
    expect(end.state).toMatchObject({ phase: 'open', offset: -200, side: 'trailing' });
  });

  it('closes when released short of half the buttons, slowly', () => {
    const state = drag([170, 150, 149, 149, 149]);
    expect(swipeEnd(state, G)).toMatchObject({ outcome: 'close', state: { phase: 'idle' } });
  });

  it('opens on a quick flick however short', () => {
    const state = drag([180, 150]);
    expect(Math.abs(state.offset)).toBeLessThan(100);
    expect(swipeEnd(state, G).outcome).toBe('open');
  });

  it('closes when the release is moving back, however far it went', () => {
    const state = drag([100, 60, 62, 90, 120]);
    expect(swipeEnd(state, G).outcome).toBe('close');
  });

  it('reveals the leading side on a swipe the other way', () => {
    const state = drag([260, 320, 321, 321, 321]);
    expect(state.side).toBe('leading');
    expect(swipeEnd(state, G).state).toMatchObject({ phase: 'open', offset: 160 });
  });

  it('does not move toward a side with no buttons', () => {
    const state = drag([260, 320], SWIPE_IDLE, { ...G, leadingWidth: 0 });
    expect(state.offset).toBe(0);
    expect(swipeEnd(state, { ...G, leadingWidth: 0 }).outcome).toBe('close');
  });

  it('resists past the buttons when no full swipe is offered', () => {
    const geometry = { ...G, fullSwipe: {} };
    const state = drag([100, -100], SWIPE_IDLE, geometry);
    expect(state.offset).toBeCloseTo(-(200 + (290 - 200) * D.elastic));
    expect(state.armed).toBe(false);
    expect(swipeEnd(state, geometry).outcome).toBe('open');
  });
});

describe('full swipe', () => {
  it('arms past three quarters of the row and commits on release', () => {
    const state = drag([100, 0, -90]);
    expect(state.armed).toBe(true);
    expect(swipeProgress(state, G)).toBe(1);
    expect(swipeEnd(state, G)).toMatchObject({ outcome: 'commit', side: 'trailing', state: { phase: 'idle' } });
  });

  it('is cancelled by dragging back before releasing', () => {
    const state = drag([100, 0, -90, 0, 100, 150, 151, 151, 151]);
    expect(state.armed).toBe(false);
    expect(swipeEnd(state, G).outcome).not.toBe('commit');
  });

  it('never commits on speed alone', () => {
    const state = drag([120]);
    expect(swipeEnd(state, G).outcome).toBe('open');
  });
});

describe('an open row', () => {
  const open = swipeOpen('trailing', G);

  it('opens from a key or a menu without a gesture', () => {
    expect(open).toMatchObject({ phase: 'open', offset: -200, side: 'trailing' });
    expect(swipeOpen('leading', { ...G, leadingWidth: 0 })).toBe(SWIPE_IDLE);
  });

  it('stays open through a tap and a vertical scroll', () => {
    expect(swipeEnd(swipeStart(open, { x: 100, y: 0, t: 0 }, G), G)).toMatchObject({ outcome: 'tap', state: { phase: 'open', offset: -200 } });
    const scrolled = drag([198], open, G, 40);
    expect(swipeEnd(scrolled, G).state).toMatchObject({ phase: 'open', offset: -200 });
  });

  it('drags closed from where it rests', () => {
    const state = drag([260, 330, 331, 331, 331], open);
    expect(state.offset).toBe(-200 + (131 - D.slop));
    expect(swipeEnd(state, G).outcome).toBe('close');
  });

  it('returns to rest when the gesture is interrupted', () => {
    expect(swipeCancel(drag([150], open))).toMatchObject({ phase: 'open', offset: -200 });
    expect(swipeCancel(drag([150]))).toBe(SWIPE_IDLE);
  });
});

describe('right to left', () => {
  it('mirrors the sides', () => {
    const state = drag([150, 100], SWIPE_IDLE, { ...G, rtl: true });
    expect(state.side).toBe('leading');
    expect(state.offset).toBeGreaterThan(0);
  });
});

describe('settings', () => {
  it('fills in what is left out', () => {
    expect(resolveSwipeSettings({ slop: 4 })).toEqual({ ...D, slop: 4 });
    expect(resolveSwipeSettings()).toEqual(D);
  });
});

describe('the commit point and the fling window', () => {
  const narrow = { rowWidth: 240, leadingWidth: 0, trailingWidth: 216, fullSwipe: { trailing: true } };
  const drag = (to: number, t = 16) => swipeMove(swipeStart(SWIPE_IDLE, { x: 230, y: 10, t: 0 }, narrow), { x: 230 - to, y: 10, t }, narrow);
  it('a narrow row does not commit while its buttons are only being revealed', () => {
    expect(drag(190).armed).toBe(false); // 180 px of travel: 75% of the row, but the buttons are 216 wide
    expect(drag(250).armed).toBe(true);
  });
  it('speed from before a pause is not a fling', () => {
    const wide = { rowWidth: 400, leadingWidth: 0, trailingWidth: 200 };
    const flick = swipeMove(swipeStart(SWIPE_IDLE, { x: 300, y: 10, t: 0 }, wide), { x: 260, y: 10, t: 20 }, wide);
    expect(swipeEnd(flick, wide, D, 30).outcome).toBe('open');
    expect(swipeEnd(flick, wide, D, 5000).outcome).toBe('close');
  });
  it('a setting passed as undefined keeps its default', () => {
    expect(resolveSwipeSettings({ commitRatio: undefined, slop: 4 })).toMatchObject({ commitRatio: 0.75, slop: 4 });
  });
});
