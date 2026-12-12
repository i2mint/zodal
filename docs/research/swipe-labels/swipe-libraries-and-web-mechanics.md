# Swipeable list rows: libraries and web-platform mechanics (theme 3)

<!-- glance: off: a reference report with its evidence, read in full by whoever builds on it; the page to glance at is synthesis.md -->

Date: 2026-12-12. Scope: decide depend / wrap / study / avoid for a reusable "labelled collection with swipe actions" component whose first consumer is a one-file plain-JS page. UX thresholds, accessibility and label models are covered by other agents; a11y appears here only where a library or guide documents it.

## Summary and recommendation

- No existing package fits the framework-free core. Every maintained swipe-row implementation is framework-bound (Ionic needs a 21 MB-unpacked Stencil package, Framework7 needs its own app shell, Konsta, react-swipeable-list, swipe-row and Motion's swipe-actions are React). The only vanilla custom element found (`swipeable-element`) is a 2-star Lit prototype published as version 0.0.0 [20][21].
- Recommendation for the core: write it (about 150-250 lines, estimate), using Pointer Events with `touch-action: pan-y`, transform-only movement and `setPointerCapture`. Own the thresholds; copy the numbers from Ionic, Framework7 and react-swipeable-list (section 5).
- Do not build the core on CSS scroll-snap. Chrome's own guides show snap gives reveal-and-rest for free but needs `IntersectionObserver` plus a 5 s deferred-removal Safari workaround for full-swipe commit, and `scrollsnapchange` is Chromium-only [4][5][8].
- Use scroll-snap, if at all, only as an optional progressive-enhancement renderer, never as the single path.
- React renderer: wrap the framework-free core in a thin hook or component, which keeps one behaviour in both renderers. If a library is wanted instead, `swipe-row` (MIT, zero deps, about 5 kB gzip, undo bar, hidden buttons for screen readers) is the closest fit but is a 5-star, 0-issue, single-author project from September 2026 [10][22]; treat it as "study", not "depend". `react-swipeable-list` is stale (last release October 2024) [11][12].
- Registry check: `swipe-actions` and `swipe-row` are taken on npm; `swipe-labels`, `swipetag`, `rowswipe`, `sliderow`, `@zodal/swipe`, `@zodal/labels`, `@zodal/ui-swipe`, `@zodal/triage` returned 404 (free) [1].
- Copy buttons: `navigator.clipboard.writeText` inside the click handler, "Copied" for about 2 s, an `execCommand('copy')` fallback only for non-secure contexts; `navigator.vibrate` does not exist on iOS Safari [3][16][17].
- Biggest pitfall: the iOS Safari edge back-swipe cannot be disabled by CSS; Ionic simply refuses to start a swipe within 15 px of the screen edge [13].

## 1. Candidates

Sizes are npm unpacked size from the registry unless marked min+gzip (bundlephobia API) [1][2]. Dates are the latest version's publish date.

| name | kind | what it gives | version, date | licence | deps, size | maintenance | verdict |
|---|---|---|---|---|---|---|---|
| Ionic `ion-item-sliding` + `ion-item-options` | web components (Stencil) | both sides, full-swipe event `ionSwipe`, elastic overdrag, RTL, one open at a time, `open()`/`close()` API | @ionic/core 9.1.0, 2026-12-09 | MIT | tslib, ionicons, @stencil/core; 21.2 MB unpacked package; per-component min+gzip not found | 52.8k stars, 444 open issues, pushed today [1][6] | study: usable standalone via `@ionic/core/components` custom elements (per README, unverified here [18]), but pulls Ionic styling and `ion-item`; not inlinable in one file. Best source for numbers |
| Framework7 Swipeout | app framework module | both sides, overswipe-to-commit button, per-row actions | framework7 9.4.0, 2026-11-27 | MIT | htm, dom7, swiper, ssr-window, path-to-regexp, skeleton-elements; 14.8 MB unpacked | 18.8k stars, 242 issues, pushed 2026-12-02 [1][6] | study: logic is jQuery-style in `src/core/components/swipeout/swipeout.js`, tied to F7 DOM and classes; do not depend |
| Konsta UI | React/Vue/Svelte on Tailwind | iOS/Material look-alike components; swipe-actions support not verified | 5.6.0, 2026-11-27 | MIT | tailwind-merge; 1.3 MB | 4.3k stars, 11 issues [1][6] | avoid for core; for React only if the app already uses Konsta |
| react-swipeable-list | React | leading/trailing actions, full-swipe `threshold` (default 0.5), mouse drag, scroll/swipe thresholds, fade-out removal | 1.10.0, 2024-10-11 | MIT | none; 20.1 kB min, 5.1 kB gzip | repo (sanddev-com, ex-sandstreamdev) 126 stars, 54 open issues, last push 2024-06-17 [1][6][2] | study: readable `SwipeableListItem.js`; stale, not depend |
| react-swipeable (Formidable) | React hook | swipe detection only (delta 10, `trackMouse` false, passive touch listeners); no row UI, no follow-the-finger | 7.0.2, 2024-11-04 | MIT | none; 3.9 kB min, 1.6 kB gzip | 2.1k stars, 30 issues, last push 2024-12 [1][6][2] | avoid: it detects flicks, it does not track movement |
| @use-gesture/react, /vanilla | hook, and framework-free | drag with pointer events, `swipe` (velocity 0.5, distance 50, duration 250 ms), axis lock, filterTaps, mouse optional | 10.3.1, 2024-03-21 | MIT | @use-gesture/core; vanilla 29.7 kB min, 8.9 kB gzip | 9.6k stars, 57 issues, last push 2024-07 [1][6][2] | wrap candidate for React only; vanilla build is 9 kB gzip, bigger than a hand-written core and unmaintained since 2024 |
| framer-motion / motion | React, and vanilla animate | drag, springs; no swipe-row | 15.0.2, 2026-12-08 | MIT | motion-dom, motion-utils; 10.9 MB unpacked | 36.3k stars, 11 issues, pushed today [1][6] | depend only if the React app already ships it; Motion's ready-made "swipe-actions" is a Motion+ (paid) React component with defaults reveal 0.25, full-swipe 0.8, reveal amount 0.5 [7] |
| swipe-row | React | buttons and full-swipe on either side, spring, haptics (Android), undo bar, hidden button for each full-swipe action, reduced motion | 1.1.0, 2026-09-27 | MIT | none; 4.1 kB gzip (bundlephobia), README says about 5 kB | 5 stars, 0 issues, pushed 2026-09-27 [1][2][10][22] | study; closest feature match to the brief, but single-author and new |
| react-swipe-to-delete-component / -ios | React | swipe to delete only | 1.0.8 (2022-04), 2.1.0 (2022-08) | MIT | tiny | abandoned | avoid |
| react-leading-trailing-swipe | none | not on npm (404) | | | | | n/a |
| swiper | carousel | slides, not rows; misuse case | 14.5.0, 2026-11-27 | MIT | 3.8 MB unpacked | active | avoid: wrong model (no action reveal, no commit) |
| Hammer.js | vanilla gestures | pan/swipe recognisers | 2.0.10, 2026-11-26 (registry); repo "pushed" 2026-12-12 | MIT | 231 kB unpacked | 24.3k stars; long dormant, a recent publish is visible, intent unverified [1][6] | avoid: touch-events era, no row logic |
| interact.js | vanilla | drag/resize, inertia | 1.10.29, 2026-11-22 | MIT | @interactjs/types; 1.4 MB | 13k stars, active | avoid: too big for one row |
| swiped-events | vanilla | `swiped-left/right` CustomEvents only | 1.2.0, 2024-04 | MIT | none; 1.9 kB min, 0.9 kB gzip | 592 stars | avoid for follow-finger; fine for a flick |
| long-press-event | vanilla | long-press CustomEvent | 2.5.2, 2026-04 | MIT | none | active | optional, not needed |
| swipe-listener | vanilla | swipe event | 1.3.0, 2020 | MIT | none | 108 stars, last push 2024-08 | avoid (same as swiped-events) |
| vanilla-swipe | vanilla | swipe callbacks, thresholds | 2.4.1, 2022-09 | MIT | none; 18.1 kB min, 4.2 kB gzip | 35 stars, last push 2024-03 | avoid |
| any-touch | vanilla | gesture recogniser set | 2.2.0, 2022-05 | MIT | several @any-touch/* | stale | avoid |
| @shopify/draggable | vanilla | sortable/drag | 1.2.1, 2025-10 | MIT | 653 kB unpacked | active | avoid: drag-and-drop, not swipe |
| slipjs (slip.js) | vanilla | swipe-to-delete and reorder on lists | 3.0.0, 2021-09 | BSD-2-Clause | none; 444 kB unpacked | stale | study only; `slip.js` name 404 |
| swipeout (npm) | vanilla | 2015 jQuery-era | 1.0.0 | ISC | interact deps | dead | avoid |
| swipeable-element | Lit custom element | `<swipeable-element>`, View Transitions for removal | 0.0.0 on npm | MIT | Lit | 2 stars, last push 2024-01 [20][21] | study; only vanilla-ish custom element found, but a prototype |
| React Aria (`react-aria`, `-components`) | React | no swipe-row; a `useSwipe` was asked about and not verified to exist | 3.54.0, 2026-12-02 | Apache-2.0 | large | active | not a swipe source; use for menu/popover primitives only |
| shadcn, Radix, Base UI, Headless UI | React | no swipe actions found in their registries; Radix context-menu (150 kB unpacked) and Base UI/Headless UI menus cover the desktop row menu | context-menu 2.4.4, 2026-12-07; base-ui 1.9.0; headless 2.2.10 | MIT | Radix menu deps | active | depend for the desktop menu in React |
| vaul | React drawer | bottom sheet for a "More..." list | 1.1.2, 2024-12-14 | MIT | radix-dialog | no release since 2024-12 | depend only if a drawer is wanted; native `<dialog>` or popover otherwise |

Not verified: whether Ionic's standalone custom-element build of `ion-item-sliding` works without the `ion-item` styling layer, and its real min+gzip size (no published figure found; measure by bundling) [18]. Not searched: a `useSwipe` in React Aria (no search run), Konsta's swipeout equivalent.

React Native / Flutter parameters worth copying (read from source): react-native-gesture-handler `ReanimatedSwipeable` exposes `friction`, `overshootFriction`, `leftThreshold`, `rightThreshold`, `overshootLeft/Right`, `dragOffsetFromLeft/Right` [14]; flutter_slidable defaults to extent ratio 0.5 and a 200 ms `Curves.ease` open/close, with `openThreshold`/`closeThreshold` between 0 and 1 [15]. The numeric defaults of RNGH were not read (constants are named, values not opened).

## 2. No-library approaches

**(a) Pointer Events + transform (recommended).** Support: Pointer Events and `setPointerCapture` Chrome 55, Firefox 59, Safari/iOS 13; `touch-action` iOS 9.3, Chrome 36, Firefox 52 [3]. Recipe: `touch-action: pan-y` on the row so the browser keeps vertical scroll and delivers horizontal moves; record the start point at `pointerdown`; lock direction at the first movement past a slop (Framework7 locks on the first move by comparing |dy| and |dx|; react-swipeable-list uses 10 px on each axis) [9][11]; after the lock call `setPointerCapture`, move with `transform: translate3d` only (Ionic sets `will-change: transform` and transitions only on release) [6a]; compute velocity from the last two or three samples; on `pointercancel` animate back to the last resting state. Trade-offs: you own click suppression, one-open-at-a-time, RTL and keyboard alternatives, but you control every threshold and it is inlinable. `pointermove` listeners on the row are non-blocking once `touch-action` is set; no `preventDefault` is needed.

**(b) CSS scroll-snap.** Chrome's "Swipe to reveal" guide: a grid with `grid-template-columns: 100% max-content`, `scroll-snap-type: x mandatory` (not proximity), `scrollbar-width: none`, `overscroll-behavior: chain` on the wrapper, `scroll-initial-target: nearest` for leading panels; JS only for `aria-expanded`, `tabindex` and `focusin` [4]. Swipe-to-remove adds a full-swipe commit via `IntersectionObserver` (thresholds 0.8 to arm, 0.2 to commit, commit fires before the snap settles), height collapse over 300 ms (150 ms reduced motion), and on Safari the row is made `inert` and removed after 5000 ms to dodge a scroll-latching bug [5]. Support: `scroll-snap-type` Safari 11+; `scrollend` Chrome 114, Firefox 109, Safari/iOS 26.2 (Baseline 2025 per MDN) [3][8]; `scrollsnapchange` Chrome 129 only, no Firefox or Safari, experimental [3][19]; scroll-driven `animation-timeline` Chrome 115, Safari 26, Firefox 159 [3]. Verdict: excellent for a no-JS reveal; weak for full-swipe commit and for an iOS-consistent feel. The guide does not cover iOS edge back-swipe or `scrollend` [4][5].

**(c) View Transitions** for the row leaving: `document.startViewTransition` Chrome 111, Safari 18, Firefox 144 [3]. Chrome's own swipe-to-remove guide does not use it (it uses CSS transitions and WAAPI), and `swipeable-element` does [5][20]. Use WAAPI (height to 0 over about 300 ms) as the baseline and View Transitions as an optional enhancement.

Other platform facts (BCD 8.1.13, all from [3]): `overscroll-behavior-x` Chrome 144, Firefox 150, Safari 16 partial, which means it is a weak lever; `navigator.vibrate` Chrome/Firefox yes, Safari and iOS none; `Clipboard.writeText` Chrome 66, Firefox 63, Safari 13.1, iOS 13.4; `ClipboardItem` Chrome 76, Firefox 127, Safari 13.1; `navigator.share` iOS 12.2, Chrome 128 desktop; Popover API (`popover` attribute) Chrome 114, Firefox 125, Safari/iOS 17; CSS anchor positioning (`anchor-name`) Chrome 125, Safari 26, Firefox 147; `<dialog>` Safari 15.4, Firefox 98. So Popover plus anchor positioning gives a library-free row menu on current browsers, with an absolute-position fallback for older Firefox/Safari.

Haptic trick: a hidden `<input type=checkbox switch>` clicked via its label plays an iOS haptic; sources date it to iOS 17.4 or 18.0 and one third-party README claims it was patched in iOS 26.5; none of this was verified from Apple or WebKit [16] (unverified). Treat it as a bonus.

## 3. Pitfalls and the numbers libraries use

- iOS Safari edge back-swipe: CSS (`touch-action`, `overscroll-behavior`) does not stop it; WebKit bug threads and an Ionic forum report show horizontal lists triggering back navigation [13][23] (unverified, snippets only). Ionic's answer in source: `canStart` returns false if the gesture starts within 15 px of the edge (mirrored for RTL) [6a]. Copy that. Chrome Android's back gesture can be quietened with `overscroll-behavior-x: none` only partly, per support above.
- iframe and standalone/PWA: the edge gesture and clipboard policy both change; an iframe needs `allow="clipboard-write"` for `writeText` [17]. PWA edge behaviour was not verified.
- Vertical vs horizontal: Framework7 decides once, on the first move, `|dy| > |dx|` means scrolling, and then stops handling the touch [9]; react-swipeable-list requires more than 10 px horizontal (swipeStartThreshold) before swiping and more than 10 px vertical (scrollStartThreshold) before yielding to scroll [11]; Ionic's gesture threshold is 5 px [6a]; react-swipeable `delta` is 10 [24].
- Click suppression after a drag: react-swipeable-list ignores the click if the mouse moved more than 10 px [11]; swipe-row blocks the click a drag ends in [10]. Capture-phase `click` listener that checks a `justDragged` flag is the vanilla equivalent.
- Mouse dragging: react-swipeable-list enables mouse; swipe-row works with a mouse; react-swipeable defaults `trackMouse: false`; use-gesture defaults to pointer events and its `pointer.touch` option is off [11][10][24][25]. Recommendation (opinion): touch and pen drag by default, mouse drag opt-in, with a visible desktop menu instead.
- Text selection, `<details>`/`<button>` rows: set `user-select: none` during an active drag only; do not start a swipe from interactive descendants unless the movement passes the slop.
- Virtualised lists: keep open-row state in the model, not the DOM, since rows are recycled (design advice, no source).
- RTL: Ionic flips the edge test with `isRTL` [6a]; use logical "start/end" naming and flip the sign once.
- Reduced motion: Chrome's guides cut the removal to 150 ms and skip the slide; swipe-row honours `prefers-reduced-motion`; Motion exposes `flat` [5][7][10].
- Performance: transform-only movement, transition only on release, `will-change: transform` on the row, measure button widths once (Ionic measures and caches option widths) [6a].

## 4. Copy actions

Best current practice (sources [3][16][17]): call `navigator.clipboard.writeText(text)` directly inside the click or pointerup handler (user activation, secure context required, `NotAllowedError` on refusal), show "Copied" for about 2 s (estimate, convention not sourced), and on rejection or insecure context fall back to a temporary `<textarea>` with `document.execCommand('copy')` and report failure honestly if that returns false. For rich copy use `navigator.clipboard.write([new ClipboardItem({'text/plain': blob, 'text/html': blob})])`; web.dev notes Safari needs the async work wrapped in a Promise inside the `ClipboardItem` because of its user-activation rules [26]. The `text/plain` plus `text/html` example is not in that article; it follows the `ClipboardItem` interface (unverified here). Web Share (`navigator.share`, iOS 12.2, Chrome Android 61) is the phone alternative for "send" actions and needs a user gesture; call `canShare` first [3].

## 5. Recommendation and sources to read

Core: hand-written Pointer Events module, one file, exported as a custom element or a plain function (`attachSwipeRow(el, options)`), with a CSS-variable-driven appearance. Reasons: size (no dependency), full control of thresholds and click suppression, no tied framework, and it is the only approach that works the same in the inlined page and in React. React renderer: wrap the core in a `useSwipeRow` effect; consider `swipe-row` only after reading its source and pinning a version.

Constants to start from (all from source files):

| source | numbers |
|---|---|
| [Ionic item-sliding.tsx](https://github.com/ionic-team/ionic-framework/blob/main/core/src/components/item-sliding/item-sliding.tsx) [6a] | gesture threshold 5 px; no start within 15 px of the edge; elastic factor 0.55 beyond the options width; `SWIPE_MARGIN` 30 px beyond the options to arm the full-swipe event; on release, close if velocity above 0.3 px/ms points back or the row is under half the options width and not moving fast; transform `translate3d(-x,0,0)`; CSS `transition: transform 500ms cubic-bezier(.36,.66,.04,1)`; one open item at a time |
| [Framework7 swipeout.js](https://github.com/framework7io/framework7/blob/master/src/core/components/swipeout/swipeout.js) [9] | direction lock on first move; release under 300 ms opens if travel is over 10 px in the swipe direction; otherwise opens only past half the actions width; `overswipeRatio` 1.2 (full-swipe commit at 120% of actions width); overdrag damped with exponent 0.8 |
| [react-swipeable-list SwipeableListItem.js](https://github.com/sanddev-com/react-swipeable-list/blob/HEAD/src/SwipeableListItem.js) [11] | full-swipe `threshold` default 0.5 of row width; 10 px swipe and scroll slop; 60 fps rAF throttle; click ignored after 10 px mouse move; CSS transitions 0.2 s (ease-out/in) for movement, 0.5 s for width and height |
| [Chrome swipe-to-remove guide](https://developer.chrome.com/docs/modern-web-guidance/guides/ui-behaviors/swipe-to-remove) [5] | arm at 0.8 visible, commit at 0.2; collapse 300 ms, 150 ms reduced |
| [use-gesture dragConfigResolver.ts](https://github.com/pmndrs/use-gesture/blob/main/packages/core/src/config/dragConfigResolver.ts) [25] | swipe velocity 0.5, distance 50 px, duration 250 ms |
| Motion swipe-actions [7] | reveal 0.25, full-swipe 0.8, reveal amount 0.5, 88 px row |

Anything important not asked: WCAG 2.5.1 means every swipe action also needs a visible button, and 2.5.8 sets 24 by 24 CSS px targets [4][5]; keep a real `<button>` per action for the desktop and keyboard path (a11y detail belongs to the other agent). Safari's scroll-snap removal bug is an extra reason to avoid snap for commit.

## Free npm names (registry returned 404 on 2026-12-12) [1]

Free: `swipe-labels`, `swipetag`, `rowswipe`, `sliderow`, `@zodal/swipe`, `@zodal/labels`, `@zodal/ui-swipe`, `@zodal/triage`. Taken: `swipe-actions` (1.1.0, 2016, MIT) and `swipe-row` (1.1.0, 2026-09, MIT). Scoped-name availability does not prove the `@zodal` org permits the publish.

## References

1. [npm registry JSON (queried per package, 2026-12-12)](https://registry.npmjs.org/)
2. [Bundlephobia size API](https://bundlephobia.com/api/size?package=%40use-gesture%2Fvanilla)
3. [MDN browser-compat-data 8.1.13](https://unpkg.com/@mdn/browser-compat-data/data.json)
4. [Chrome: Swipe to reveal](https://developer.chrome.com/docs/modern-web-guidance/guides/ui-behaviors/swipe-to-reveal.md.txt)
5. [Chrome: Swipe to remove](https://developer.chrome.com/docs/modern-web-guidance/guides/ui-behaviors/swipe-to-remove.md.txt)
6. [GitHub repository API (stars, issues, last push)](https://api.github.com/repos/ionic-team/ionic-framework)
6a. [Ionic item-sliding.tsx and .scss](https://github.com/ionic-team/ionic-framework/blob/main/core/src/components/item-sliding/item-sliding.tsx)
7. [Motion: swipe-actions](https://motion.dev/ui/components/swipe-actions)
8. [MDN: Element scrollend event](https://developer.mozilla.org/en-US/docs/Web/API/Element/scrollend_event)
9. [Framework7 swipeout.js](https://github.com/framework7io/framework7/blob/master/src/core/components/swipeout/swipeout.js)
10. [swipe-row README](https://github.com/nahkar/swipe-row)
11. [react-swipeable-list SwipeableListItem.js](https://github.com/sanddev-com/react-swipeable-list/blob/HEAD/src/SwipeableListItem.js)
12. [react-swipeable-list on npm](https://www.npmjs.com/package/react-swipeable-list)
13. [Ionic forum: horizontal list triggers back navigation](https://forum.ionicframework.com/t/swiping-left-to-right-on-ion-grid-horizontal-list-triggers-back-navigation-gesture/239601) (unverified, search snippet only)
14. [RNGH ReanimatedSwipeable.tsx](https://github.com/software-mansion/react-native-gesture-handler/blob/main/packages/react-native-gesture-handler/src/components/ReanimatedSwipeable/ReanimatedSwipeable.tsx)
15. [flutter_slidable source](https://github.com/letsar/flutter_slidable/tree/master/lib/src)
16. [ios-haptics README](https://unpkg.com/ios-haptics@3.1.1/README.md) (unverified, search snippet only); [WebKit: An HTML Switch Control](https://webkit.org/blog/15054/an-html-switch-control/) (unverified)
17. [MDN: Clipboard.writeText](https://developer.mozilla.org/en-US/docs/Web/API/Clipboard/writeText) (the iframe policy line is the fetch tool's general knowledge, not on the page)
18. [@ionic/core README](https://unpkg.com/@ionic/core@9.0.9/README.md) (unverified, search snippet only)
19. [MDN: Element scrollsnapchange event](https://developer.mozilla.org/en-US/docs/Web/API/Element/scrollsnapchange_event)
20. [TonySpegel/swipeable-element](https://github.com/TonySpegel/swipeable-element)
21. [swipeable-element on npm](https://registry.npmjs.org/swipeable-element)
22. [swipe-row on npm](https://registry.npmjs.org/swipe-row)
23. [WebKit bug 240183](https://bugs.webkit.org/show_bug.cgi?id=240183) (unverified, search snippet only)
24. [react-swipeable src/index.ts](https://github.com/FormidableLabs/react-swipeable/blob/main/src/index.ts)
25. [use-gesture dragConfigResolver.ts](https://github.com/pmndrs/use-gesture/blob/main/packages/core/src/config/dragConfigResolver.ts)
26. [web.dev: Async clipboard](https://web.dev/articles/async-clipboard)
