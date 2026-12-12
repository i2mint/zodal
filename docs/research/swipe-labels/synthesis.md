# Labelled rows with swipe actions: research synthesis

*2026-12-12 · for a zodal component that labels list rows by swipe, menu or key · decision: [ADR 0003](../../adr/0003-labelled-rows-and-swipe-actions.md)*

## Summary and recommendation

**Build it, do not adopt it: a small framework-free swipe row, and labels that are paths (`archive/done`), so a label carries its family by construction.** No maintained library does swipe rows without a framework, and every platform agrees on the gesture.

| Question | Answer | Rests on |
|---|---|---|
| What does the gesture do? | A short swipe latches the row open on up to three buttons (reveal); a full swipe runs the side's one default (execute); dragging back cancels | UIKit, Fluent, Wear OS, Ionic, Framework7 all ship exactly this [1][2][3][4][5] |
| Which side is which? | Trailing (swipe left in left-to-right text) demotes, leading promotes. Only "the removing action is trailing" is a convention, so sides are data | Apple puts the destructive default trailing; mail apps differ and most let people choose [1][6] |
| Is swipe enough? | No. It is a shortcut. Every action is also on a visible per-row More menu and on keys | WCAG 2.5.1 and 2.5.7 require a path-free, drag-free route [7][8]; NN/g: "Take caution when using it as a primary method" [9] |
| What is a label? | A path: `archive/done`. Its family is derived from the prefix, so "a specific label carries its family's label" holds by construction | Obsidian nested tags (prefix match), GitLab scoped labels (one value per scope) [10][11] |
| What do labels do to the list? | A hiding family takes the row out of the default view and keeps it. Families in one slot exclude each other. Deleting for good is allowed only from a hidden row | Gmail archive; GitLab scoped labels; Trello: "To delete a card, you must first archive it" [11][12][13] |
| How is a mistake taken back? | Undo after every label, a key for it, and the hidden rows' own view | UIKit's full swipe is on by default and easy to trigger [1]; WCAG 2.5.2 allows "undo" [14] |
| Which library? | None for the core. `undo-toast` for the toast. A React renderer wraps the same core | [libraries report](swipe-libraries-and-web-mechanics.md) |

The gesture, as numbers (all from open-source defaults, to be tuned on a phone):

```
finger travel →   0        10 px          half the buttons        75% of the row
                  |  slop   |   follows    |   latches open         |  armed: the default
                  |  (page  |   the finger |   on release           |  fills the row; release
                  |  scrolls)                                        |  applies it, drag back cancels
```

<details>
<summary>What already existed in-house</summary>

- A triage survey for a many-session report (seen, later, done, resurfacing; swipe only as a shortcut to visible buttons) [15].
- An undo-toast standard with its timing and accessibility rules, and a package that implements it [16].
- Tag widgets (`@zodal/ui` `tag-logic`, `@zodal/ui-vanilla` tag input and chip filter), press feedback and a copy control, a list row with operations and a More menu.
- `zodal-groups`' membership model with exclusive families (`FamilyRule`), and polytag's view model with tag families and inverses. Both are heavier than a two-level scheme on a flat array of strings; the label model here uses their names so an adapter can follow.

Nothing in the family drew a swipe row or modelled label families with a default per swipe side.

</details>

<details>
<summary>The four reports, and each one's main finding</summary>

| Report | Its main finding |
|---|---|
| [Swipe-action patterns](swipe-action-patterns.md) | One gesture, two phases (reveal, then execute). Sides are not standard. Distance-coded multi-action swipes have only anecdotal support, so distance chooses only between open and commit |
| [Accessibility and desk equivalents](swipe-accessibility-and-desktop.md) | A row swipe is both a path-based gesture and a dragging movement. The dependable twin is a persistent More button; single-letter keys must act only while the list has focus (WCAG 2.1.4). Ends with a 15-line contract |
| [Libraries and web mechanics](swipe-libraries-and-web-mechanics.md) | Every maintained swipe row is framework-bound (Ionic, Framework7, React). CSS scroll snap gives reveal for free but not a dependable full-swipe commit (`scrollsnapchange` is Chromium-only, Safari needs a workaround). Pointer Events with `touch-action: pan-y` is the core |
| [Label and triage models](label-and-triage-models.md) | One exclusive disposition stored as a path, free labels beside it. Reasons are optional and after the fact: no study shows that asking at dismiss time helps. Proposes names and icons |

</details>

<details>
<summary>Where the reports disagree, and what was chosen</summary>

- **Scroll snap or pointer events.** Chrome's guidance builds swipe-to-reveal on `scroll-snap-type: x mandatory` with no gesture listeners [17]; the libraries report recommends against it for the core because the full-swipe commit then needs an `IntersectionObserver` and a Safari workaround. Chosen: pointer events. The row never becomes a scroller, so it cannot chain into the browser's history gesture, and one code path serves the vanilla and the React renderer.
- **Names.** The label report proposes Archive and Saved; the working names in the request were about leaving the view and about coming back to an item afterwards. A word like Later already means *hidden until a time* in triage products (snooze) [15], so a label that keeps a row in view should not be called that. Chosen: **Archive** (demotion family) and **Saved** (promotion family); the scheme is data, so a host renames either.
- **Reasons at swipe time.** Linear, GitHub and Jira ask for a reason when closing; no product found asks at swipe time. Chosen: the full swipe applies the family alone, and the specific label is one more tap (the revealed second button, More…, or the menu).
- **Edge of the screen.** CSS cannot stop iOS Safari's back gesture. Chosen: Ionic's answer, a swipe never starts within 15 px of the screen edge [4].
- **Trackpad swipe.** Native mail clients take two-finger horizontal scroll as a row swipe; no web precedent was verified and it competes with history navigation. Not built; a mouse gets the menu and the keys.

</details>

## The default vocabulary

Short names, one word where possible, each with a Lucide icon name. Paths are ids; names are display text.

| Role | Name | Id | Means | Icon |
|---|---|---|---|---|
| Demotion family, the trailing full swipe | Archive | `archive` | out of the main view, kept | `archive` |
| specific | Done | `archive/done` | handled | `circle-check` |
| specific | Stale | `archive/stale` | no longer relevant | `circle-x` |
| specific | Filed | `archive/filed` | still relevant, kept for reference | `library` |
| specific | Noise | `archive/noise` | never needed it | `bell-off` |
| Promotion family, the leading full swipe | Saved | `saved` | worth coming back to; stays in view | `bookmark` |
| specific | Pinned | `saved/pinned` | stays at the top | `pin` |
| specific | Follow up | `saved/follow-up` | I have to act on it | `flag` |
| Mark, set by the copy actions | Copied | `copied` | its content or its reference was taken elsewhere | `copy-check` |

A custom label is typed in the picker; typed under a family it is `archive/<name>` or `saved/<name>` and behaves as that family, typed alone it is a free label.

<details>
<summary>The copied reference: one line a person reads and an agent resolves</summary>

One line that a person can read and an agent can resolve without guessing: a title, an address, and the command that prints the record. The id is minted independently of the content; a revision is appended only to pin a version [18][19].

```
[<title, about 80 characters>](<address of the item>) · resolve: <command> <id>
```

</details>

<details>
<summary>Open questions</summary>

- The thresholds come from other frameworks' defaults, not from a study. A phone session with the built component should confirm the latch at half the buttons' width and the commit at 75% of the row.
- Whether the default vocabulary's four demotion reasons are the right ones for a list of questions and answers is a matter of use; the scheme is data so the list can change without code.
- Haptics on commit: `navigator.vibrate` does not exist on iOS Safari and the switch-input trick is unverified. Left out.

</details>

## REFERENCES

[1] [Apple: UISwipeActionsConfiguration.performsFirstActionWithFullSwipe](https://developer.apple.com/documentation/uikit/uiswipeactionsconfiguration/performsfirstactionwithfullswipe)
[2] [Microsoft Learn: Swipe (SwipeControl), Reveal and Execute modes](https://learn.microsoft.com/en-us/windows/apps/design/controls/swipe)
[3] [Android: Swipe to reveal (Wear OS design)](https://developer.android.com/design/ui/wear/guides/components/swipe-to-reveal)
[4] [Ionic source: item-sliding.tsx](https://github.com/ionic-team/ionic-framework/blob/main/core/src/components/item-sliding/item-sliding.tsx)
[5] [Framework7 source: swipeout.js](https://github.com/framework7io/framework7/blob/master/src/core/components/swipeout/swipeout.js)
[6] [Apple: swipeActions(edge:allowsFullSwipe:content:)](https://developer.apple.com/documentation/swiftui/view/swipeactions(edge:allowsfullswipe:content:))
[7] [W3C: Understanding SC 2.5.1 Pointer Gestures](https://www.w3.org/WAI/WCAG22/Understanding/pointer-gestures.html)
[8] [W3C: Understanding SC 2.5.7 Dragging Movements](https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html)
[9] [Nielsen Norman Group: Using swipe to trigger contextual actions, 2017](https://www.nngroup.com/articles/contextual-swipe/)
[10] [Obsidian Help: Tags (nested tags)](https://help.obsidian.md/tags) (unverified: seen in a search result)
[11] [GitLab Docs: Labels (scoped labels)](https://docs.gitlab.com/user/project/labels/)
[12] [Gmail Help: Archive or mute Gmail messages](https://support.google.com/mail/answer/6576)
[13] [Trello: Archiving and deleting cards](https://support.atlassian.com/trello/docs/archiving-and-deleting-cards/)
[14] [W3C: Understanding SC 2.5.2 Pointer Cancellation](https://www.w3.org/WAI/WCAG22/Understanding/pointer-cancellation.html)
[15] [crowsnest: triage UX for a many-session report](https://github.com/addaix/crowsnest/blob/main/crowsnest/data/skills/crowsnest-report/references/triage-ux.md)
[16] [undo-toast: the undo-toast standard](https://github.com/thorwhalen/undo-toast/blob/main/docs/research/undo-toast-standard.md)
[17] [Chrome for Developers: Swipe to reveal](https://developer.chrome.com/docs/modern-web-guidance/guides/ui-behaviors/swipe-to-reveal)
[18] [RFC 8141: Uniform Resource Names](https://www.rfc-editor.org/rfc/rfc8141)
[19] [Model Context Protocol: Resources](https://modelcontextprotocol.io/specification/2025-06-18/server/resources)

References [1] to [5], [7], [8], [9], [11], [13] and [17] were opened and their quoted wording or constants checked on 2026-12-12. The four reports carry their own reference lists and say which of their sources were only seen in search results.
