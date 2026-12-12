# Swipe-action patterns on list rows (touch): research for a "labelled collection with swipe actions" component

<!-- glance: off: a reference report with its evidence, read in full by whoever builds on it; the page to glance at is synthesis.md -->

Date: 2026-12-12. Method: primary docs and source files opened this session where marked; items seen only in search-result snippets are marked (unverified). Nothing here comes from memory without a label.

## Summary and recommendation

- The pattern the component wants has a standard shape on every platform: a partial swipe leaves the row open on a few buttons (Fluent calls this "Reveal"), a full swipe runs one action (Fluent: "Execute"). Apple, Wear OS, Ionic, Framework7 and Fluent all combine both in one gesture: release past a reveal point and the row latches open, drag to the far end and the first action fires [1][2][4][7][8][11].
- Recommended terms: code and docs say "swipe actions" for the feature, "leading" and "trailing" for sides (they flip in right-to-left text; Apple and Android both define sides this way), "reveal" for the partial state, and "full swipe" for the commit [2][5]. Use "execute" only for the Fluent-style single-action mode; avoid "swipe-to-dismiss" (it implies the row leaves the list) and "swipeout"/"sliding item" (framework names).
- The component's design (one side demotes, the other promotes; partial = 2-3 buttons incl. "More...", full = the side's default) matches Apple Mail and Fluent's own list example. Convention is not strict: Apple puts the destructive default on the trailing side and Mail's "positive" actions (Mark as Read, Flag) on the leading side; email apps differ widely and most are user-configurable [17][19][21][25].
- Hard numbers to start from (all from open-source defaults, not a perceptual study): reveal latch at about 25-50% of the revealed width or row, full-swipe commit at 70-80% of the row width, rubber-band factor 0.55 past the buttons, fling velocity above 0.3 px/ms flips the decision, ignore drags starting within 15 px of the screen edge [9][15][10][7].
- Keep three safeguards, each backed by a source: every swipe action must have a visible equivalent [16][31][35]; the full-swipe default must be reversible with an undo toast (undo timing is covered elsewhere) [7][35]; and the component must stop horizontal drags from chaining into browser back-navigation [16].
- Distance-coded multi-action swipes (Mailbox, Spark, Fastmail: short vs long on each side) exist and are configurable, but I found no study of their error rate; the only evidence is reviews and forum complaints about forgetting and accidental triggers [23][33][34][36]. For the component, "partial = options, full = one default" is the safer reading, with distance selecting only between "latched" and "committed".
- Not verifiable here: Material 3 text guidance (the site serves an empty shell), Apple HIG swipe-action text (the lists page has none), button widths, haptic specs, and any rigorous discoverability statistic.

## 1. Platform specifications

| Platform | Term | What the source says | Ref |
|---|---|---|---|
| UIKit | `UISwipeActionsConfiguration`, `performsFirstActionWithFullSwipe` | "When this property is set to true, a full swipe in the row performs the first action listed in the actions property. The default value of this property is true." | [1] |
| SwiftUI | `swipeActions(edge:allowsFullSwipe:content:)` | `edge` defaults to trailing, `allowsFullSwipe` to true. Actions appear in listed order starting from the originating edge. First action for each direction is the full-swipe action. Role `.destructive` renders red; `.tint` overrides colour. Calling the modifier twice on one edge accumulates actions. Adding swipe actions removes the synthesised Delete from `onDelete`. Docs give no maximum number of actions. | [2] |
| Apple HIG | none found | The HIG "Lists and tables" page has no swipe-action guidance; its only swipe sentences concern watchOS paging. HIG text on swipe actions could not be retrieved. | [3] |
| Fluent / WinUI `SwipeControl` | `SwipeMode.Reveal`, `SwipeMode.Execute`; `LeftItems`, `RightItems`, `TopItems`, `BottomItems`; `SwipeBehaviorOnInvoked` | Reveal: swipe opens a menu of one or more commands; user must tap one; the menu stays open until a command, swipe back, tap off or scroll away; "safer, more versatile", fine for destructive actions. Execute: single command; releasing past a threshold runs it, pulling back before release cancels it; more colour and label feedback; "best used when the action ... is most common". Use for lists where each item has 1-3 actions. Do not combine horizontal swipe with horizontal navigation; keep actions consistent across items; short labels. One item set per direction. | [4] |
| Android Compose M3 | `SwipeToDismissBox`, values `StartToEnd`, `EndToStart`, `Settled` | Directions are defined relative to reading direction. Default positional threshold is 56 dp. It is a dismiss-only primitive (one action per direction, committed by passing the threshold), not a reveal-buttons control. | [5][6] |
| Wear OS (Material) | "swipe to reveal" | Partial swipe left reveals actions, tap to run; full swipe commits the primary action; 2 slots (primary, optional secondary); on commit the button expands to the full width with a label; undo chip for destructive primary actions. Thresholds: under 50% of the screen snaps back; 50-75% stays open; over 75% performs the primary action. | [7] |
| Material 3 / Material 2 | "swipe" on list items | Could not be read (m3.material.io and m2.material.io served no body text). A search snippet says M2 lists let a swipe in either direction perform an action and reveal an icon as a "leave-behind" (unverified). | [18] |

Fluent's two modes are the closest named taxonomy, and its own list example uses the same split as the component: a Reveal menu on one side, an Execute single action on the other [4].

## 2. What products do

Only cells backed by an opened or snippet source are filled; "n/f" means not found in this session.

| Product | Leading (right swipe) | Trailing (left swipe) | Partial vs full | Configurable | Revealed actions | Undo | Ref |
|---|---|---|---|---|---|---|---|
| Apple Mail iOS | Mark as Read (default) | Flag (default), plus More, Archive/Trash | Slow drag opens menu; full swipe left runs the rightmost action | Yes, Settings > Mail > Swipe Options; one choice per direction, the others are fixed (Delete, More) | up to 3 on the left plus "More" (third-party description) | shake-to-undo (forum report) | [17][18][36] |
| Gmail mobile | Archive (default) | Archive (default) | One swipe, no reveal buttons | Yes: archive, delete, mark read/unread, move to, snooze, none; device-specific | 0 (single action) | snackbar (not verified) | [19][20] |
| Outlook mobile | configurable | configurable | n/f | Yes: Delete, Archive, Flag, Mark as Read, Move, Read & Archive, Schedule | n/f | n/f | [21] |
| Spark | configurable, short and long | configurable, short and long | Four slots: short and long on each side | Yes, per device | 1 per slot | n/f | [22] |
| Fastmail mobile | Archive (default) | Delete (default) | Short and long swipes on both sides | Yes: 4 custom swipes from 8 actions, colours customisable | 1 per slot | n/f | [23][24] |
| Superhuman mobile | Reminder (default) | Done (default) | n/f | Yes, via the "Swipes" command | n/f | n/f | [25] |
| Hey | n/f | n/f | n/f | n/f | n/f | n/f | search found no swipe mapping |
| Things 3 | Schedule (opens "When" picker) | Select (multi-select mode) | n/f | n/f | 0 | n/f | [26] |
| Todoist | configurable | configurable | n/f | Yes: Complete, Schedule, Delete, Reminders, Select (Android only) | n/f | n/f | [27] |
| Apple Reminders | Indent (reveal) | Delete (reveal) | n/f | no | 1-2 | shake or three-finger swipe left | [32] |
| Telegram chat list | Pin / mark read | Mute, Delete, Archive | n/f | Yes on Android; iOS per third-party guide | up to 3 | n/f | [28] |
| WhatsApp iPhone chat list | Pin, Read/Unread | More, Archive | partial reveal; guides disagree on directions | n/f | 2 | n/f | [29] (unverified) |
| Readwise Reader mobile | configurable | configurable | n/f | Yes, Account > Customize swipes | n/f | n/f | [30] |
| Linear mobile, Slack mobile | n/f | n/f | Slack: "all actions that are available via swipe gesture are also accessible by visible onscreen buttons" | n/f | n/f | n/f | [31] |
| Mailbox (2013) | short: archive; long: delete | short: snooze; long: add to list | distance selects the action; colour cues | n/f | 1 per distance | swipe back to undo (review) | [33][34] |

Apple Notes and Messages swipe actions: not found.

Consistency finding: the side is not standardised. Apple, Todoist and Reminders put the "removing" action on the trailing side; Things puts scheduling leading; Superhuman puts "Done" on the left swipe (trailing in left-to-right text), Gmail and Fastmail use the same action on both sides or archive-right/delete-left. Because nearly every mail/task product made the mapping configurable, the evidence is that no mapping is a de-facto standard beyond "destructive on the trailing side" [2][17][19][23][25][27]. A promote/demote split is therefore a product-level convention the component must teach and let users flip.

## 3. Terminology

| Term | Where used | Verdict for code/docs | Ref |
|---|---|---|---|
| swipe actions | UIKit, SwiftUI, Gmail/Outlook/Telegram settings | Primary name | [1][2][19][21] |
| leading / trailing | UIKit, SwiftUI edges; Flutter "start"/"end" panes; Ionic `side="start"/"end"` | Use for sides (RTL-safe) | [2][5][8][13] |
| reveal / execute | Fluent `SwipeMode` | Use for the two phases | [4] |
| swipe to reveal | Wear OS, Chrome guidance | Acceptable synonym in prose | [7][16] |
| full swipe | UIKit, SwiftUI | Use for the commit | [1][2] |
| contextual swipe | Nielsen Norman Group | Use only when citing the research | [35] |
| swipe-to-dismiss | Compose, Flutter `Dismissible` | Avoid: implies row removal | [5][10] |
| overswipe | Framework7 | Alternative to "full swipe"; skip | [11] |
| swipeout, sliding item | Framework7, Ionic | Library names; skip | [8][11] |

## 4. Thresholds and feel (numbers from sources)

| Parameter | Value | Source |
|---|---|---|
| Reveal latch (Motion `revealThreshold`) | 0.25 of row; row then snaps open to 0.5 of width | [15] |
| Full-swipe commit | 0.8 of row (Motion); over 75% of screen (Wear OS); 1.2 x button width (Framework7 `overswipeRatio`); open amount past options width + 30 px (Ionic `SWIPE_MARGIN`) | [15][7][11][9] |
| Close-or-open decision | Ionic: release inside half the resting point closes it, unless velocity above 0.3 flips it; Flutter slidable: open/close thresholds default to half of the pane extent; RNGH: half the panel width | [9][14][12] |
| Dismiss threshold | Flutter `Dismissible` 0.4 of width, fling velocity at least 700 px/s; Compose 56 dp | [10][6] |
| Rubber-banding | Ionic `ELASTIC_FACTOR` 0.55 past the option width; RNGH `overshootFriction` default 1 (none) | [9][12] |
| Gesture start | Ionic drag threshold 5 px, ignores starts within 15 px of the screen edge | [9] |
| Direction lock | RNGH `dragOffsetFromLeft` default 10 | [12] |
| One row open at a time | Ionic `closeOpened()`; Motion's list "coordinates single-open state"; Flutter slidable closes on scroll | [8][15][13] |
| Close on tap-off, scroll | Fluent: closes on swipe back, tap off, or scrolled away | [4] |
| Visual commit cue | Wear OS button expands to full width with label; Fluent changes colour and label orientation; Ionic expandable option fills the item; Framework7 adds `swipeout-overswipe-active` | [7][4][8][11] |
| Max actions | Fluent 1-3 per item; Ionic up to two option groups; Wear OS 2 slots; Apple none documented | [4][8][7][2] |
| Hit target | at least 24 x 24 CSS px for revealed buttons (WCAG 2.5.8, via Chrome guide); platform minimums are larger | [16] |
| Haptic tick, button widths, icon plus label rules | Not verified from any primary source in this session | n/f |

Estimate (labelled): a web component could start at latch at 25% of the buttons' total width, commit at 75-80% of row width, 0.55 elastic factor, and tune with a phone test. Chrome's guidance for web is to use native scroll snapping (`scroll-snap-type: x mandatory`) instead of intercepting `touchmove`, which keeps scrolling on the compositor [16].

## 5. Usability evidence and known problems

- Discoverability: NN/g states swipe actions have "no visible cues", users who learned the gesture may forget it, and "burying key actions behind a contextual swipe prevents users from discovering them" [35]. NN/g's advice, in its words: "Take caution when using it as a primary method of providing actions for content" [35]. The article is dated 12 February 2017 and reads as expert review with app examples, not a measured study.
- Other NN/g problems: swipe obscures the item being acted on; non-standard action mappings (a Spotify example offered "Save" on the destructive side); too many actions behind one swipe; the same gesture meaning different things by state (the "fan effect"); accidental data loss; conflicts with back navigation and platform edge gestures [35].
- Accidental activation: Apple Community and MacRumors forum threads (iOS 8 onward) report full-swipe deletes triggered by light touches and a wish for a confirm or a "do nothing" option on full swipe; shake-to-undo was the common workaround [36] (unverified, forum anecdotes). Counterpoint: the delete is recoverable from Trash, and users can reassign the full-swipe action [17][36].
- Web back-swipe: Chrome sets `overscroll-behavior-x: none` on a swipe-to-remove row to stop chaining into history navigation [16]; a WebKit bug report says Safari ignored `contain` for two-finger trackpad navigation [37] (unverified, snippet). Whether iOS Safari's screen-edge back gesture can be blocked from page code: not found.
- Teaching: Windows' XAML list controls ship a hint animation on press-and-hold; component-library advice is a one-time "peek" nudge on the first row, skipped when visible buttons already exist [38][39] (blog and vendor advice, unverified). A blog claims 30-50% of first-time users miss swipe without a hint, with no named study; treat as unsupported [38]. Baymard found that sites telling users about hidden image gestures helped them, an analogy not a swipe finding [40] (unverified).
- Disconfirming/positive evidence: reviewers of Mailbox said they quickly built muscle memory and that colour-coded short/long swipes solved their gesture-recall problem, while another noted forgetting after time away [34]. No quantified comparison of swipe against buttons was found.

## 6. Multi-level patterns

- "More..." reveal (Apple Mail): the partial swipe shows a few buttons including More, which opens further options; the full swipe runs the rightmost action [17]. The exact More content (action sheet vs menu) was not confirmed from Apple's text [17]. This is the pattern closest to "partial = options, full = default", and Wear OS and Fluent document the same split as two phases of one gesture [4][7].
- Progressive (distance-coded) swipe: Mailbox mapped short and long swipes on each side to four different actions, with colour as the cue; "a swipe to archive transitions into a delete if you swipe far enough" [33][34]. Spark and Fastmail kept four slots (short/long x left/right) but made them configurable, with Fastmail adding user-set colours "because ... color can be a great reminder" [22][24]. No source gives the distance boundary between short and long [23].
- Evidence on distance-coded swipes is thin: reviews and forum comments only [33][34][36]. NN/g warns that one gesture with several meanings raises recall cost [35]. Recommendation: let distance choose only between "open" and "commit"; if you offer a short/long split, make the colour and label of the exposed action change at the boundary (Fluent and Wear OS do this) and keep both actions reversible.

## 7. Things you did not ask about

- Flutter and Ionic both ship "expandable" last-button behaviour; Framework7 restricts it to the outermost button on each side [11]. Copy that restriction: only the default action may be full-swipe.
- Fluent's `BehaviorOnInvoked` (Auto, Close, RemainOpen) is a useful parameter: Reveal buttons close the row after tapping, Execute keeps it open [4].
- SwiftUI removes the built-in delete when you add swipe actions [2]; the equivalent here is to ensure the component does not silently add a destructive action.
- Direction handling: Compose and Flutter define sides in reading direction so RTL flips automatically [5][10].
- Accessibility and desktop equivalents are researched elsewhere; the one-line pointers are WCAG 2.5.1 (no swipe-only functionality) and keeping revealed buttons out of the tab order until open [16].

## REFERENCES

Opened this session unless marked (unverified: seen only in a search result).

1. [Apple: performsFirstActionWithFullSwipe (JSON doc)](https://developer.apple.com/tutorials/data/documentation/uikit/uiswipeactionsconfiguration/performsfirstactionwithfullswipe.json)
2. [Apple: swipeActions(edge:allowsFullSwipe:content:) (JSON doc)](https://developer.apple.com/tutorials/data/documentation/swiftui/view/swipeactions(edge:allowsfullswipe:content:).json)
3. [Apple HIG: Lists and tables (JSON doc)](https://developer.apple.com/tutorials/data/design/human-interface-guidelines/lists-and-tables.json)
4. [Microsoft Learn: Swipe (SwipeControl), Windows apps](https://learn.microsoft.com/en-us/windows/apps/design/controls/swipe)
5. [Android: SwipeToDismissBoxValue](https://developer.android.com/reference/kotlin/androidx/compose/material3/SwipeToDismissBoxValue)
6. [Android: SwipeToDismissBoxDefaults](https://developer.android.com/reference/kotlin/androidx/compose/material3/SwipeToDismissBoxDefaults.md.txt)
7. [Android: Swipe to reveal (Wear OS design)](https://developer.android.com/design/ui/wear/guides/components/swipe-to-reveal)
8. [Ionic: ion-item-sliding](https://ionicframework.com/docs/api/item-sliding)
9. [Ionic source: item-sliding.tsx](https://raw.githubusercontent.com/ionic-team/ionic-framework/main/core/src/components/item-sliding/item-sliding.tsx) (constants read through a summarising fetch)
10. [Flutter source: dismissible.dart](https://raw.githubusercontent.com/flutter/flutter/master/packages/flutter/lib/src/widgets/dismissible.dart) (constants read through a summarising fetch)
11. [Framework7: Swipeout](https://framework7.io/docs/swipeout)
12. [react-native-gesture-handler: Reanimated Swipeable](https://docs.swmansion.com/react-native-gesture-handler/docs/components/reanimated_swipeable/)
13. [flutter_slidable on pub.dev](https://pub.dev/packages/flutter_slidable)
14. [flutter_slidable source: action_pane.dart](https://raw.githubusercontent.com/letsar/flutter_slidable/master/lib/src/action_pane.dart)
15. [Motion: Swipe actions component](https://motion.dev/ui/components/swipe-actions)
16. [Chrome for Developers: Swipe to reveal](https://developer.chrome.com/docs/modern-web-guidance/guides/ui-behaviors/swipe-to-reveal)
17. [Apple iPhone User Guide: Mail (swipe passages)](https://support.apple.com/guide/iphone/iph376ef8aa3/ios); More-button and Swipe Options details via [MacRumors how-to](https://www.macrumors.com/how-to/customize-apple-mail-inbox-gestures-ios-11/) (unverified)
18. [Material Design 2 lists](https://m2.material.io/go/design-lists) (unverified; m3.material.io and m2 gesture pages returned no text)
19. [Google Workspace Updates: customizable swipe actions in Gmail for iOS, 2019](https://workspaceupdates.googleblog.com/2019/03/take-action-faster-with-customizable.html)
20. [9to5Google: Gmail Android custom swipe actions](https://9to5google.com/2018/06/08/gmail-android-custom-swipe-actions/) (unverified)
21. [Microsoft Support: How do I customize my swipe options (Outlook mobile)](https://support.microsoft.com/en-US/Outlook/how-do-i-customize-my-swipe-options)
22. [Spark Help: Manage emails with swipes](https://sparkmailapp.com/help/manage-your-inbox/manage-emails-with-swipes)
23. [Fastmail Help: Custom swipes](https://www.fastmail.help/hc/en-us/articles/4763978773007)
24. [Fastmail blog: More swipe options on mobile](https://www.fastmail.com/blog/more-swipe-options-on-mobile-let-you-work-faster/)
25. [Superhuman Help: Customizing swipes and triage bar](https://help.superhuman.com/hc/en-us/articles/38458431506067-Customizing-Swipes-and-Triage-Bar) (unverified; page returned 403, defaults read from a search snippet)
26. [Cultured Code: Things 3 gestures](https://culturedcode.com/things/support/articles/2803582/)
27. [Todoist Help: Change your swipe actions](https://todoist.com/help/articles/how-to-change-your-swipe-actions)
28. [Android Central: Telegram chat-list swipe gestures](https://www.androidcentral.com/how-customize-chat-list-swipe-gestures-telegram) (unverified)
29. [iGeeksBlog: WhatsApp tips for iPhone](https://www.igeeksblog.com/whatsapp-tips-tricks-iphone/) (unverified)
30. [Readwise Reader docs: navigation FAQ](https://docs.readwise.io/reader/docs/faqs/navigation) (unverified, snippet)
31. [Slack blog: simpler, more organized Slack on your phone](https://slack.com/blog/productivity/simpler-more-organized-slack-mobile-app) (unverified, snippet)
32. [Apple iPhone User Guide: Reminders](https://support.apple.com/en-asia/guide/iphone/set-reminders-iph88463e18/13.0) (unverified, snippet)
33. [MacStories: A month with Mailbox](https://www.macstories.net/reviews/a-month-with-mailbox/)
34. [TidBITS: Mailbox for iPhone eases email triage](https://tidbits.com/2013/02/22/mailbox-for-iphone-eases-email-triage-but-lacks-key-features/) and [BetaNews on Mailbox](https://betanews.com/2013/05/27/mailbox-on-ios-is-a-major-improvement-over-the-official-gmail-client) (both unverified, snippets)
35. [Nielsen Norman Group: Using swipe to trigger contextual actions](https://www.nngroup.com/articles/contextual-swipe/)
36. [Apple Community: Annoying swipe function (full-swipe delete)](https://discussions.apple.com/thread/254341136) and [MacRumors forum threads](https://forums.macrumors.com/threads/mail-disable-quick-swipe-delete.1958087) (unverified, snippets)
37. [WebKit Bugzilla 240183: overscroll-behavior-x contain](https://bugs.webkit.org/show_bug.cgi?id=240183) (unverified, snippet)
38. [Dolfy blog: swipe-to-delete discoverability](https://www.dolfy.ai/blog/swipe-to-delete-gesture-discoverability-mobile-apps) (unverified, weak: statistics unsourced)
39. [Microsoft: Guidelines for swipe animations (swipe hint)](https://msdn.microsoft.com/en-in/library/windows/apps/jj655416.aspx) (unverified, snippet)
40. [Baymard: Mobile image gestures](https://baymard.com/research-articles/mobile-image-gestures) (unverified, snippet)
41. [crowsnest: triage UX for a many-session report (earlier survey, not repeated here)](https://github.com/addaix/crowsnest/blob/main/crowsnest/data/skills/crowsnest-report/references/triage-ux.md)
