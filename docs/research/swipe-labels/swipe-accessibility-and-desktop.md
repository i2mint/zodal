# Accessibility of swipe row actions and their non-gesture, desktop and keyboard equivalents

<!-- glance: off: a reference report with its evidence, read in full by whoever builds on it; the page to glance at is synthesis.md -->

Research theme 2 for the reusable web component "labelled collection with swipe actions". Date: 2026-12-12. Method: pages opened with WebFetch this session (cited without a marker) plus 10 WebSearch calls; references known only from search-result text are marked (unverified).

## Summary and recommendation

- A row swipe that follows the finger is both a path-based gesture (WCAG 2.5.1, Level A) and a dragging movement (2.5.7, Level AA). Both require a single-pointer way to do the same thing without a path or drag, so every swipe label needs a tap/click/keyboard route [1][2].
- The route the platforms themselves recommend is the same on iOS, Android and web: swipe is a shortcut, and each action also exists as a visible control. Apple: "if you use a swipe gesture to dismiss a view, also make a button available" [11]; Android: expose the swipe as a custom accessibility action [16].
- Recommended primary affordance: a persistent "More" (ellipsis) button on every row, at least 24 CSS px (2.5.8) and 44 px on touch, opening a menu that lists every action, including the two swipe defaults. Swipe, hover buttons, long-press and keys are shortcuts to that menu.
- The web has no ARIA "actions" role. `aria-actions` is a proposal for ARIA 1.3 and was still an open pull request ("waiting for implementations") on the page opened for this report [19]. Do not depend on it; use a menu button.
- Single-letter keys need care: WCAG 2.1.4 requires that they can be turned off, remapped, or are active only while the component has focus [6]. Scope `e`, `l`, `z`, `j`, `k`, `?` to the focused list. Gmail ships its shortcuts off by default [21].
- Undo on a timer is a time limit set by the content (2.2.1); give a second undo route with no timer (a persistent "Undo" key plus the destination view), because Todoist's undo works only while its message is on screen [9][26].
- Do not make two-finger horizontal wheel scrolling a default swipe on the web. I could verify the idea only for native apps (Outlook for Mac needs a multi-touch trackpad [28]); I found no verified web precedent and could not verify how browsers' history gestures interact with it. Ship it as an off-by-default seam.
- Row-exit animation: replace the slide with a fade or height collapse under `prefers-reduced-motion` [10][11].

## 1. Normative requirements that decide the design

**2.5.1 Pointer Gestures (A).** Wording: "All functionality that uses multipoint or path-based gestures for operation can be operated with a single pointer without a path-based gesture, unless a multipoint or path-based gesture is essential." The Understanding document says a swipe or flick is path-based, "only recognized when the user moves in a mostly straight line from the start-point to the end-point". Its examples are pinch-to-zoom with plus/minus buttons and a swipe carousel with back/forward buttons. Browser-level horizontal flicks for back/forward are user-agent gestures and out of scope [1]. So a row swipe is not exempt, and "essential" cannot be argued for applying a label.

**2.5.7 Dragging Movements (AA, new in 2.2).** Wording: "All functionality that uses a dragging movement for operation can be achieved by a single pointer without dragging, unless dragging is essential or the functionality is determined by the user agent and not modified by the author." The Understanding document adds that the alternative "can't exclusively rely on a path-based gesture, such as swiping or flicking" [2]. A row that tracks the finger is author-implemented, so it is covered.

**2.5.2 Pointer Cancellation (A).** One of four must hold, including: "Completion of the function is on the up-event, and a mechanism is available to abort the function before completion or to undo the function after completion" [3]. Design consequence (my inference): apply the label on release past the threshold, and let dragging back below the threshold before release cancel it; undo covers the rest. Never apply on the down or move event.

**2.5.8 Target Size (Minimum) (AA).** "The size of the target for pointer inputs is at least 24 by 24 CSS pixels", with exceptions for spacing, an equivalent control on the same page, inline targets, user-agent controls and essential presentation. The "Equivalent" exception means a revealed swipe button under 24 px is tolerable only if the More button meets the size. 2.5.5 (AAA) uses 44 by 44 CSS px [4]. Apple's HIG gives a 44 by 44 pt default and 28 by 28 pt minimum for iOS [11].

**2.1.1 Keyboard (A).** "All functionality of the content is operable through a keyboard interface", except where the function "requires input that depends on the path of the user's movement and not just the endpoints" [5]. Applying a label depends only on the endpoint, so there is no exception.

**2.1.4 Character Key Shortcuts (A), not in the brief but decisive.** A single-character shortcut must satisfy one of: "A mechanism is available to turn the shortcut off", "to remap the shortcut to include one or more non-printable keyboard keys", or "The keyboard shortcut for a user interface component is only active when that component has focus" [6].

**2.4.3 Focus Order, 2.4.7 Focus Visible, 4.1.2 Name, Role, Value (unverified: pages not opened).** Consequences (my inference): revealed swipe buttons must not sit in the tab order while visually off-screen, and the More button and menu items need names that say the label ("Label as Out of view") [14b][14c][14d]. **2.4.11 Focus Not Obscured (AA)** names sticky footers and non-modal dialogs as risks, so a bottom action bar or toast must not cover the focused row; the fix it lists is CSS `scroll-padding` [7].

**4.1.3 Status Messages (AA).** Messages "can be programmatically determined through role or properties" so they are presented "without receiving focus"; the technique is `role="status"`, with a warning that live regions can make an app too "chatty" [8]. Use one persistent polite region: "Labelled Out of view. Undo". The undo toast research is not repeated here.

**2.2.1 Timing Adjustable (A).** For a content-set time limit, the exceptions are real-time, essential, or longer than 20 hours. The page does not mention toasts; its reasoning implies a timed undo toast is exempt only if the user has another route to the same function [9]. Apple's HIG also says "Minimize use of time-boxed interface elements" and prefers explicit dismissal [11].

**2.3.3 Animation from Interactions (AAA).** "Motion animation triggered by interaction can be disabled"; sufficient techniques are C39 and SCR40, both using `prefers-reduced-motion` [10]. Apple's list: "Replacing transitions in x-, y-, and z-axes with fades to avoid motion" [11].

## 2. How native platforms expose swipe actions, and the web equivalent

- **iOS.** `UIAccessibilityCustomAction` is "a custom action to perform on an accessible object"; "VoiceOver lets users access actions quickly using the Actions rotor" [13]. SwiftUI `swipeActions` and `UISwipeActionsConfiguration` define swipe buttons and a full-swipe default (`allowsFullSwipe` defaults to true: "a full swipe automatically performs the first action") [14][15]. Apple's own pages I opened do not say the swipe buttons appear in the rotor automatically; a WWDC 2019 session summary (search result) describes custom actions as attached to each cell, selectable by swiping up/down then double-tapping (unverified) [21b]. HIG Accessibility: "Offer alternatives to gestures ... if you use a swipe gesture to dismiss a view, also make a button available so people can tap or use an assistive device" [11]. HIG Gestures: custom gestures should be "Not the only way to perform an important action", and "Use shortcut gestures to supplement standard gestures, not replace them" [12]. The "Lists and tables" HIG page, as opened, contains no swipe-action guidance [12b].
- **Android.** "For complex interactions not mappable to standard taps, use `customActions`"; "if your app lets users drag an item to another location or swipe on an item in a list, you can provide an alternate way ... users of TalkBack, Voice Access, or Switch Access can perform actions that might otherwise be available only through gestures"; the sample exposes a `SwipeToDismissBox` as `CustomAccessibilityAction(label = "Remove article from list")`, reachable "through the actions menu" [16]. The official swipe-to-dismiss page I opened has no accessibility note [17]. Buffer reported that its swipe actions "do not work well" with TalkBack and moved the actions to a bottom sheet opened by long-press, and also had to relabel TalkBack's generic "Double tap and hold to long press" [18]. The Material 3 gestures page opened as a title and summary only, so I could not quote Material's wording (unverified) [37].
- **Switch Control / Voice Control / Voice Access.** Apple lists Voice Control, Switch Control and Full Keyboard Access as technologies to test with, and says to label elements for Voice Control [11]. The named, visible More button and named menu items serve voice users ("tap More").
- **Web equivalent.** There is no actions role. `aria-actions` (ID references from an element to its action buttons) is ARIA 1.3 proposal PR 1805: not merged, labelled "waiting for implementations"; a reviewer noted VoiceOver confusion about inherited actions [19]. A search result reports a Chromium intent-to-ship in 2026 (unverified) [20]. The usable pattern today is a visible menu button per row (`aria-haspopup="menu"`, APG menu button pattern: page not opened), or a toolbar if three or more controls are grouped: the APG toolbar page says to "use toolbar as a grouping element only if the group contains 3 or more controls", with one tab stop and arrow keys inside [32].
- **What web screen-reader users get.** Gmail: Google tells screen-reader users to use focus mode, select a conversation with `x` (the count is announced), and says "Some conversation actions, such as archive or delete, are unavailable when no conversation is selected" [22]; hover icons are not mentioned there. Outlook web: not checked. Ionic `ion-item-sliding`: the API page has no accessibility note [36]; my search found no issue about its keyboard or screen-reader reach, which is not proof of none. Framework7 swipeout: a search found no accessibility documentation; I cannot say what it exposes.

## 3. Desktop equivalents shipped by products

Cells marked n/v were not verified in this session.

| Product | Hover-revealed row actions | Right-click menu | Keyboard shortcuts | Selection + toolbar | Drag |
|---|---|---|---|---|---|
| Gmail web | Reported: archive, delete, mark unread, snooze icons (snooze hover seen in a search result only) (unverified) [25b] | n/v | `e` archive, `#` delete, `b` snooze, `l` label menu, `v` move, `s` star, `z` undo, `x` select, `j`/`k`, `Shift+i`/`Shift+u` read/unread, `?` help; off until enabled in Settings [21] | `x` selects; some actions need a selection [22] | n/v |
| Superhuman | n/v | n/v | `e` Done, `h` Remind Me, `l` label, `z` undo, `Cmd+K` (search result, official help page not opened) (unverified) [24b]; mobile: swipe left Done, right Reminder (unverified) | n/v | n/v |
| Apple Mail (macOS) | n/v | n/v | n/v | n/v | Two-finger trackpad swipe on rows reported (old guides; current setting unclear) (unverified) [34] |
| Outlook web / Mac | n/v | n/v | Web: `E` archive, `Delete`, `Insert` flag, `Ctrl+Z` undo; no snooze listed [27] | n/v | Mac: swipe left/right assignable to Delete, Archive, Mark as Read, Flag; needs multi-touch trackpad or Magic Mouse [28] |
| Linear | n/v | n/v | `Cmd/Ctrl+K` command menu, `/` search, `G` then `I` inbox, `?` list [23b]; archive, snooze, label keys not found | n/v | n/v |
| Things | n/v | n/v | Mac keys not verified | iOS: swipe left selects, swipe right sets When [29] | iOS: tap-hold drag |
| Todoist web | n/v | n/v | `E` complete, `T` date, `L` label, `V` move, `X` select, `J`/`K`, `?` list, `Cmd/Ctrl+K`; undo (`Cmd/Ctrl+Z`) works only while the Undo message is on screen [26] | `X` selects focused task | Keyboard move mode `Shift+Space`, arrows, `Space`, `Esc` |
| GitHub notifications | n/v | n/v | `E` done, `Shift+I` read, `Shift+U` unread, `Shift+M` unsubscribe, `?` dialog, `G` then `N` notifications [23] | n/v | n/v |
| Notion, Slack message hover toolbars | not searched | not searched | not searched | not searched | not searched |

**Conventional key set derived from the verified rows.** Archive/hide: `e` (Gmail, Outlook web, GitHub, Superhuman, Todoist complete): strongest convention. Snooze/later: no consensus (`b` Gmail, `h` Superhuman, `t` Todoist date). Label: `l` (Gmail, Superhuman, Todoist). Undo: `z` (Gmail, Superhuman), `Cmd/Ctrl+Z` elsewhere. Select: `x` (Gmail, Todoist). Move down/up: `j`/`k` (Gmail, Todoist). Help: `?` (Gmail, GitHub, Todoist, Linear). Command palette: `Cmd/Ctrl+K`. Copy link: no convention found; a search result says Linear uses `Cmd+.` for copy issue ID (unverified) [23c]. Recommendation: defaults `e` hide, `l` label menu, `z` undo, `x` select, `?` help, with the later-label key configurable (a keymap seam), and everything else in the More menu.

## 4. Non-gesture paths on touch

Options, ranked for "swipe is the shortcut":

1. **Persistent More button** opening the same menu: always visible, one tap, works for VoiceOver, TalkBack, Switch, voice and keyboard. This matches Apple's "also make a button available" [11] and Android's "alternate way to complete these user flows" [16]. A design system page (ServiceNow, search result only) says more than three swipe actions should collapse into an ellipsis that opens an action sheet (unverified) [35]. Cost: width on narrow rows.
2. **Selection mode with a bottom action bar**: needed anyway for bulk actions (in-house rule, not repeated). Beware 2.4.11: keep the focused row clear of the bar [7].
3. **Actions in the expanded row**: good, but adds a step and needs the row to be openable.
4. **Long-press menu**: undiscoverable, and TalkBack announces only "Double tap and hold to long press" unless labelled [16][18]. Offer as an extra, with a label such as "Open actions" (the Compose `onLongClickLabel`).

## 5. Focus and keyboard model

- **Structure.** `role="list"` of `listitem`s, each holding the row's primary control and the More button, is the simplest accessible baseline (two tab stops per row). For long lists, a roving single tab stop per row is better, but the APG grid page warns it needs custom focus code and that screen readers in application mode announce only focusable content [31]. The `feed` role is for articles loaded on scroll and uses `Page Down`/`Page Up`, not arrows [30]; `listbox` does not allow interactive children (ARIA rule from memory, not verified). Recommendation: list baseline; a roving "row focus" mode behind a seam, with `j`/`k` and arrows.
- **Keys active only when the list has focus** (2.1.4 third option) [6]. `Enter` opens, `Shift+F10` or the menu key and `Enter` on More open the menu (menu key: my recollection, not verified). `Delete`/`Backspace` map to the demotion default only if the default is reversible.
- **Focus after a move.** Not covered by a source I opened. Design choice: after a row leaves the view, focus goes to the next row (previous if last, the list container if empty); after Undo, focus returns to the restored row's primary control. Avoids focus loss to `body`, which is what happens when the focused element is removed.
- **Live region.** One persistent `role="status"` (polite) region present before the update [8]; do not use `alert` for routine confirmations (4.1.3 lists that as a failure for non-urgent content) [8].
- **Revealed buttons.** If swipe reveals buttons that exist in the DOM, make them `inert` or removed from tab order until revealed; keyboard users use More.
- **Reduced motion.** Under `prefers-reduced-motion`, no slide: fade the row and collapse its height, or show the label change in place [10][11].
- **Trackpad horizontal scroll.** Outlook for Mac supports trackpad swipes on rows [28]; Apple HIG says custom gestures must work with touch and trackpad on Mac [12]. On the web I could not verify browser history-swipe conflicts. MDN says `overscroll-behavior-x` sets behaviour at a horizontal scroll boundary and is "Limited availability" (not Baseline), and does not mention history navigation [33]. If offered: opt-in, handle only `wheel` events where `|deltaX| > |deltaY|` inside a row, set `overscroll-behavior-x: contain` on the list, and treat release (wheel end) as the commit point. Untested here.

## 6. Discoverability that is accessible

Visible More button on every row (affordance and the equivalent); a chevron or grabber hint is decoration (`aria-hidden`); a one-time hint on first touch use, dismissible and replayable; a `?` shortcuts sheet (Gmail, GitHub, Todoist, Linear all use `?` [21][23][24][26]); tooltips on hover buttons that show the shortcut, also exposed as `aria-keyshortcuts` (attribute from memory, not verified); WebAIM list discussion reports custom actions are discovered late by screen-reader users (search result, unverified) [35b], so the More button, not the rotor, is the reliable route.

## Also worth knowing

- Full swipe is easy to trigger by accident; Apple defaults it on for the first action [15]. Restrict it to reversible labels and pair with undo (2.5.2 allows "undo") [3].
- Colour: Apple says to convey information with more than colour alone [11]; promotion/demotion sides need icon and text, not only colour.
- Terminology: "swipe actions" (iOS: `UISwipeActionsConfiguration`, leading/trailing); "swipe to dismiss/reveal" (Material, `SwipeToDismissBox`); "item sliding" (Ionic); "swipeout" (Framework7); "leave-behind"; "custom accessibility actions" / "Actions rotor"; "row actions", "hover actions", "quick actions"; "overflow" / "kebab" / "More" menu; "path-based gesture"; "dragging movement"; "triage".

## Accessible contract checklist for the component

1. Every label reachable by swipe is also in the row's More menu, reachable by tap, click and keyboard (2.5.1, 2.5.7, 2.1.1).
2. The More button is present on every row at all times, name includes the row title ("More actions for <title>"), at least 24 by 24 CSS px (44 px on touch).
3. Applying a label on a pointer happens only on release past the threshold; releasing below it, or dragging back, cancels with no change (2.5.2).
4. Full swipe applies only the side's default label, and only if that label is reversible; every application offers Undo.
5. Revealed swipe buttons are not focusable while hidden (`inert`); no focusable control is ever fully covered by a sticky bar or toast (2.4.11).
6. Single-character keys (`e`, `l`, `z`, `j`, `k`, `x`, `?`) act only while the list has focus, and the keymap is remappable or can be turned off (2.1.4).
7. `?` opens a shortcuts sheet listing every key; hover buttons show the key in a tooltip.
8. After a label removes a row from the view, focus moves to the next row (previous if last, else the list); after Undo, focus returns to the restored row.
9. A single polite `role="status"` region, present in the DOM from load, announces "Labelled <label>. Undo" without moving focus (4.1.3); no `role="alert"` for routine labelling.
10. Undo is reachable without a timer: a persistent key (`z`) and the destination view; the toast itself is dismissible and pausable on hover and focus (2.2.1).
11. Menu items have names that state the result ("Label as Out of view"), with the current label exposed as state (`aria-checked`/text) (4.1.2, unverified page).
12. Under `prefers-reduced-motion`, no horizontal slide: fade or height collapse only (2.3.3, HIG).
13. Colour never carries the promotion/demotion distinction alone: each side has an icon and text.
14. Wheel-based horizontal swipe is off by default; when on, `overscroll-behavior-x: contain` is set on the list and a keyboard/pointer alternative remains.
15. Automated test: with keyboard only (no pointer events) and with a screen reader or accessibility-tree snapshot, apply, undo and re-apply each label from the first row and from a row in the middle of the list.

## Gaps and queries not run

- Not verified: Material 3 swipe wording (page returned only a summary), Gmail/Outlook web hover icons, right-click menus in every product, Apple Mail macOS actions, Superhuman official help (403/404; search-result text only), Linear archive/snooze/label keys, Things for Mac keys, Notion and Slack hover toolbars, `aria-actions` implementation status in browsers, VoiceOver behaviour for swipe actions on web content, Ionic and Framework7 real screen-reader behaviour.
- Searches not run: Notion/Slack hover toolbars; Outlook web hover actions; Apple Mail right-click menu; `wheel` `deltaX` and browser history-swipe conflicts on the web; MDN `prefers-reduced-motion`; APG menu button page; WCAG 2.4.3, 2.4.7, 4.1.2 pages (not opened).
- No search was refused.

## REFERENCES

1. [WCAG 2.2 Understanding SC 2.5.1 Pointer Gestures](https://www.w3.org/WAI/WCAG22/Understanding/pointer-gestures.html)
2. [WCAG 2.2 Understanding SC 2.5.7 Dragging Movements](https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html)
3. [WCAG 2.2 Understanding SC 2.5.2 Pointer Cancellation](https://www.w3.org/WAI/WCAG22/Understanding/pointer-cancellation.html)
4. [WCAG 2.2 Understanding SC 2.5.8 Target Size (Minimum)](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html)
5. [WCAG 2.2 Understanding SC 2.1.1 Keyboard](https://www.w3.org/WAI/WCAG22/Understanding/keyboard.html)
6. [WCAG 2.2 Understanding SC 2.1.4 Character Key Shortcuts](https://www.w3.org/WAI/WCAG22/Understanding/character-key-shortcuts.html)
7. [WCAG 2.2 Understanding SC 2.4.11 Focus Not Obscured (Minimum)](https://www.w3.org/WAI/WCAG22/Understanding/focus-not-obscured-minimum.html)
8. [WCAG 2.2 Understanding SC 4.1.3 Status Messages](https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html)
9. [WCAG 2.2 Understanding SC 2.2.1 Timing Adjustable](https://www.w3.org/WAI/WCAG22/Understanding/timing-adjustable.html)
10. [WCAG 2.2 Understanding SC 2.3.3 Animation from Interactions](https://www.w3.org/WAI/WCAG22/Understanding/animation-from-interactions.html)
11. [Apple HIG: Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility)
12. [Apple HIG: Gestures](https://developer.apple.com/design/human-interface-guidelines/gestures)
12b. [Apple HIG: Lists and tables](https://developer.apple.com/design/human-interface-guidelines/lists-and-tables)
13. [Apple: UIAccessibilityCustomAction](https://developer.apple.com/documentation/uikit/uiaccessibilitycustomaction)
14. [Apple: UISwipeActionsConfiguration](https://developer.apple.com/documentation/uikit/uiswipeactionsconfiguration)
14b. [WCAG 2.2 Understanding SC 2.4.3 Focus Order](https://www.w3.org/WAI/WCAG22/Understanding/focus-order.html) (unverified)
14c. [WCAG 2.2 Understanding SC 2.4.7 Focus Visible](https://www.w3.org/WAI/WCAG22/Understanding/focus-visible.html) (unverified)
14d. [WCAG 2.2 Understanding SC 4.1.2 Name, Role, Value](https://www.w3.org/WAI/WCAG22/Understanding/name-role-value.html) (unverified)
15. [Apple: SwiftUI swipeActions(edge:allowsFullSwipe:content:)](https://developer.apple.com/documentation/swiftui/view/swipeactions(edge:allowsfullswipe:content:))
16. [Android: Principles for improving app accessibility (Compose)](https://developer.android.com/guide/topics/ui/accessibility/principles)
17. [Android: Swipe to dismiss or update (Compose)](https://developer.android.com/develop/ui/compose/touch-input/user-interactions/swipe-to-dismiss)
18. [Buffer: Announce Your Actions, making gesture actions accessible](https://buffer.com/resources/announce-actions/)
19. [w3c/aria pull request 1805: aria-actions](https://github.com/w3c/aria/pull/1805)
20. [Chromium blink-dev: Intent to Ship: aria-actions](https://groups.google.com/a/chromium.org/g/blink-dev/c/DNE6dB1AS0Y) (unverified)
21. [Gmail help: Keyboard shortcuts](https://support.google.com/mail/answer/6594)
21b. [WWDC 2019 session 250, Custom actions in accessibility](https://developer.apple.com/videos/play/wwdc2019/250) (unverified)
22. [Gmail help: Use Gmail with a screen reader](https://support.google.com/mail/answer/90559)
23. [GitHub Docs: Keyboard shortcuts](https://docs.github.com/en/get-started/accessibility/keyboard-shortcuts)
23b. [Linear: Navigating Linear](https://linear.app/enablement/guide/navigating-linear)
23c. [Linear changelog: international keyboard shortcut improvements](https://linear.app/changelog/2019-06-20-international-keyboard-shortcut-improvements) (unverified)
24b. [Superhuman: Remind Me / Mark Done help articles and shortcut sheet](https://help.superhuman.com/hc/en-us/articles/43822934607251-Remind-Me) (unverified)
25b. [Computerworld: Gmail tips, snoozing shortcuts](https://www.computerworld.com/article/3269415/gmail-tips-snoozing-shortcuts-and-other-time-savers.html) (unverified)
26. [Todoist: Keyboard shortcuts](https://www.todoist.com/help/articles/use-keyboard-shortcuts-in-todoist-Wyovn2)
27. [Microsoft: Keyboard shortcuts for Outlook](https://support.microsoft.com/en-us/office/keyboard-shortcuts-for-outlook-3cdeb221-7ae5-4c1d-8c1d-9e63216c1efd)
28. [Microsoft: Customize swipe gestures in Outlook for Mac](https://support.microsoft.com/en-us/topic/c8534c2e-1002-450d-a8f3-e53cc8e36b1d)
29. [Things: Gestures](https://culturedcode.com/things/support/articles/2803582/)
30. [WAI-ARIA APG: Feed pattern](https://www.w3.org/WAI/ARIA/apg/patterns/feed/)
31. [WAI-ARIA APG: Grid pattern](https://www.w3.org/WAI/ARIA/apg/patterns/grid/)
32. [WAI-ARIA APG: Toolbar pattern](https://www.w3.org/WAI/ARIA/apg/patterns/toolbar/)
33. [MDN: overscroll-behavior-x](https://developer.mozilla.org/en-US/docs/Web/CSS/overscroll-behavior-x)
34. [MacSales: Gestures in Mail on macOS Catalina](https://eshop.macsales.com/blog/58886-how-to-use-gestures-in-mail-on-macos-catalina/) (unverified)
35. [ServiceNow Horizon: Swipe actions](https://horizon.servicenow.com/native-mobile/components/mobile-component-swipe-actions) (unverified)
35b. [WebAIM list archive, message 49632](https://www.webaim.org/discussion/mail_message?id=49632) (unverified)
36. [Ionic: ion-item-sliding API](https://ionicframework.com/docs/api/item-sliding)
37. [Material Design 3: Gestures](https://m3.material.io/foundations/interaction/gestures) (unverified: page returned a summary only)
