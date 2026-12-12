# ADR 0003: Labelled rows and swipe actions: logic in `@zodal/ui`, renderers in the renderer packages

*Status: accepted, 2026-12-12 · packages: `@zodal/ui`, `@zodal/ui-vanilla` · [i2mint/zodal#177](https://github.com/i2mint/zodal/issues/177)*

**No new package. The label model and the swipe gesture are two zod-free modules behind a new entry, `@zodal/ui/logic`; each renderer package draws over them; `@zodal/ui-vanilla` also builds them into one file for a page with no build.**

| Part | Home | Why there |
|---|---|---|
| Label families (`label-families.ts`) | `@zodal/ui/logic` | Logic two renderers share, like `tag-logic` |
| Swipe state machine (`swipe.ts`) | `@zodal/ui/logic` | Pure; a vanilla and a React renderer feed it pointer events |
| Swipe row, row menu, label sheet, filter chips | `@zodal/ui-vanilla` (a React twin later) | DOM |
| One-file bundle (`labelled-rows.iife.js`) | `@zodal/ui-vanilla` | A static page inlines it; it contains no Zod |
| Undo | the host's, through one argument | `undo-toast` already is the standard; the renderer does not draw a second one |

## Context

A list that fills with items a person has dealt with needs a way to put them out of view without deleting them, a way to mark the ones to come back to, and a quick route to both on a phone. The request: swipe one way to demote, the other to promote; a full swipe applies the side's general label, a partial swipe shows a few options and "More"; a specific label always carries its family's label; labels can be filtered on and added to. Research: [`docs/research/swipe-labels/synthesis.md`](../research/swipe-labels/synthesis.md) and the four reports beside it.

zodal had tag widgets (`tag-logic`, the vanilla tag input and chip filter), list rows with operations and a More menu, press feedback and a copy control. It had no swipe row and no notion of a label family.

## Decision

### 1. A label is a path; its family is the first segment

`archive/done` is in the family `archive`. Nothing else is stored, so "a specific label carries its family's label" cannot drift: `hasLabel(labels, 'archive')` is a prefix match. An item stores a flat array of label ids, the most specific only.

A family (`LabelFamily`) has a general label (its own id), specific labels, and four optional properties: `side` (which swipe reveals it), `hides` (its items leave the default view and are kept), `slot` (families sharing a slot exclude each other, so an item is archived or saved, not both) and `allowCustom`. Labels outside every family are free and stack. `marks` are free labels the app sets itself.

The default scheme, `TRIAGE_LABEL_SCHEME`: **Archive** (trailing, hides; Done, Stale, Filed, Noise), **Saved** (leading; Pinned, Follow up), and the mark **Copied**. A host passes its own scheme to rename or replace any of it.

Every change returns `{ before, after, added, removed }`; undo is "put `before` back". Deleting for good is allowed only from a hidden item (`canPurge`), so delete is always a second step.

### 2. The gesture is a pure state machine with the platforms' two phases

`swipeStart` / `swipeMove` / `swipeEnd` take pointer positions and a measured geometry and return the content's offset, whether the default is armed, and what a release did (`tap`, `open`, `close`, `commit`). A short swipe latches open on the side's buttons; past 75% of the row the default is armed and release runs it; dragging back cancels; speed alone never commits. A swipe does not start within 15 px of the screen edge (the browser's back gesture) and yields to a mostly vertical move. The numbers are `DEFAULT_SWIPE_SETTINGS`, taken from Ionic, Framework7 and Wear OS.

### 3. Swipe is a shortcut, and the renderer makes that true

WCAG 2.5.1 and 2.5.7 require a path with no gesture. A renderer of this component must give every row a visible menu button reaching every action a swipe reaches, keep revealed buttons inert until the row is open, and bind single-letter keys only while the list has focus (2.1.4). The contract is the checklist at the end of [the accessibility report](../research/swipe-labels/swipe-accessibility-and-desktop.md).

### 4. `@zodal/ui/logic` is a zod-free entry

A static page that inlines its scripts cannot carry Zod. The new entry re-exports only modules that import no package at all, and a test walks its import graph to keep it so. `tag-logic` is not moved there: it reaches Zod through `optionRaw`, and moving it is a separate change.

## Seams

| Seam | v1 default | Replacement already in view |
|---|---|---|
| the scheme | `TRIAGE_LABEL_SCHEME` | a host's own families and names |
| where labels are stored | the host's `load` / `save` pair | a zodal `DataProvider` field; `@zodal/groups-core` membership edges |
| undo | the host's `offerUndo` | `undo-toast` (`offerUndo`) |
| gesture numbers | `DEFAULT_SWIPE_SETTINGS` | a host's `Partial<SwipeSettings>` |
| the renderer | `@zodal/ui-vanilla` | a React renderer over the same logic ([#163](https://github.com/i2mint/zodal/issues/163)) |

## Alternatives weighed

| Option | Verdict | Why not |
|---|---|---|
| A new package (`@zodal/labels`, `@zodal/swipe`) | no | Two small modules with no dependency; a package is owed when a second kind of consumer needs them without `@zodal/ui`, and none does |
| `@zodal/groups-core` | later, as an adapter | Its edge model (typed membership, closure, profiles) is far more than a two-level scheme on a flat array needs; the names here follow its `FamilyRule` |
| polytag | no | A composition tier that depends on both the store and the UI side; a renderer cannot depend on it |
| A third-party swipe library | no | Every maintained one is bound to a framework (Ionic, Framework7, React); the gesture is about 250 lines |
| CSS scroll snap for the row | no | Reveal is free, but a dependable full-swipe commit needs `scrollsnapchange` (Chromium only) or an observer plus a Safari workaround |
| A swipe hint on `OperationDefinition` in `@zodal/core` | not yet | No second consumer; revisit with the row actions menu ([#163](https://github.com/i2mint/zodal/issues/163)) |

## Consequences

- `@zodal/ui` gains an entry and exports; nothing existing changes (a patch release under [versioning.md](../versioning.md)).
- A renderer package that draws labelled rows carries the accessibility contract as tests.
- The thresholds are copied defaults, not measurements: they are settings so a host can tune them on a device.
- The strongest argument against this placement: an API with one consumer enters a core package. It is kept small (plain functions, one data shape) so that changing it later is cheap.
