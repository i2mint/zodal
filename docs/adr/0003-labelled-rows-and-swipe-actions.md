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

### 4. `@zodal/ui/logic` is a zod-free entry, and the only path to these modules

A static page that inlines its scripts cannot carry Zod. The new entry re-exports only modules that import no package at all, and a test walks its import graph to keep it so. The root entry does not repeat them: one API has one import path, and names such as `MAIN_VIEW` stay out of the namespace where the view model of `docs/views-selection.md` lives. One exception, added for i2mint/zodal#179: the action feedback (`FEEDBACK_MS`, `createActionFeedback`, `isCommandFailure`, `logic/feedback.ts`) is on both entries, because it was on the root first and a zod-free page needs it for a button. In the ESM build both entries share one module; the CJS build carries two copies, so compare its results, not its objects. `tag-logic` is not moved there: it reaches Zod through `optionRaw`, and moving it is a separate change.

### 5. The headless controller is logic too, and a change is always a list

`createLabelController` (in `logic/label-controller.ts`) holds who has which labels, changes them, saves, takes a failed save back and keeps the undo history. It has no DOM, so a renderer for any framework draws over the same one instead of copying it.

A change is `{ changes: [{ id, change }], via, message, undo() }` whether it touched one item or a selection: `apply`, `remove` and `toggle` take one id or several, and a batch has one message and one undo. Each change can be taken back by itself, whatever came after: the revert removes what that change added and puts back what it removed, on top of what the item holds now. That is what makes a toast's Undo button and an undo key agree. Saves of one item never overlap, and a failed save goes back to what the store is known to hold.

### 6. How this sits beside views, selection and trash

`docs/views-selection.md` is the general model; this is a small special case of it, kept flat on purpose.

| Here | In the general model |
|---|---|
| a label view (`main`, a family, a label, `all`) | a `View` whose `Membership.rule` is a filter over the labels field: `labelViewFilter(scheme, viewId)` returns that filter in `FilterExpression`'s shape, so a store can run it |
| `hides` (archive) | not trash: an archived item is kept and listed under its own view. Delete stays `withTrash`'s (`deletedAt`), a second step that `canPurge` allows only from a hidden item |
| `apply(ids, label)` | an action lifted to a `Selection`; this module takes the ids and leaves choosing them to the host |

Bulk labelling in a renderer (tick boxes, "all matching") is not built here. Whether it builds on core `Selection` or on `@zodal/groups-ui`'s `tagging` plan is open, and is tracked with the adapter in [i2mint/zodal-groups#86](https://github.com/i2mint/zodal-groups/issues/86).

## Seams

| Seam | v1 default | Replacement already in view |
|---|---|---|
| the scheme | `TRIAGE_LABEL_SCHEME` | a host's own families and names |
| the names people typed for their labels | the scheme's `names` (to start with), `withLabelName`, and the controller's `nameLabel` with `saveNames(names)` | stored beside the labels, in the same `DataProvider` |
| where labels are stored | the host's `labels` (to start with) and `save(id, labels)` | a zodal `DataProvider` field; `@zodal/groups-core` membership edges ([i2mint/zodal-groups#86](https://github.com/i2mint/zodal-groups/issues/86)) |
| undo | the host's `offerUndo` | `undo-toast` (`offerUndo`) |
| gesture numbers | `DEFAULT_SWIPE_SETTINGS` | a host's `Partial<SwipeSettings>` |
| the renderer | `@zodal/ui-vanilla` | a React renderer over the same logic ([#163](https://github.com/i2mint/zodal/issues/163)) |

NOT seams: the path rule (a label's family is its first segment), the two-phase gesture (reveal, then arm), and the three routes to every action (swipe, menu, key). A host that needs another of those needs another component.

Surface for v1: a DOM renderer (`@zodal/ui-vanilla`) and its one-file build. The one-command test: a second renderer changes nothing in `logic/`.

Extraction: these modules become their own package when a consumer needs them without `@zodal/ui` *as an npm dependency*. A page with no bundler is not that consumer (it takes the renderer's one-file build), but a logic-only npm consumer would have to install `zod` and `@zodal/core` today; that is the trigger.

## Alternatives weighed

| Option | Verdict | Why not |
|---|---|---|
| A new package (`@zodal/labels`, `@zodal/swipe`) | no | Two small modules with no dependency; a package is owed when a second kind of consumer needs them without `@zodal/ui`, and none does |
| `@zodal/groups-core` | later, as an adapter ([i2mint/zodal-groups#86](https://github.com/i2mint/zodal-groups/issues/86)) | Its edge model (typed membership, closure, profiles) is far more than a two-level scheme on a flat array needs; the names here follow its `FamilyRule` |
| polytag | no | A composition tier that depends on both the store and the UI side; a renderer cannot depend on it |
| A third-party swipe library | no | Every maintained one is bound to a framework (Ionic, Framework7, React); the gesture is about 250 lines |
| CSS scroll snap for the row | no | Reveal is free, but a dependable full-swipe commit needs `scrollsnapchange` (Chromium only) or an observer plus a Safari workaround |
| A swipe hint on `OperationDefinition` in `@zodal/core` | not yet | No second consumer; revisit with the row actions menu ([#163](https://github.com/i2mint/zodal/issues/163)) |

## Consequences

- `@zodal/ui` gains an entry and exports; nothing existing changes (a patch release under [versioning.md](../versioning.md)).
- A renderer package that draws labelled rows carries the accessibility contract as tests.
- The thresholds are copied defaults, not measurements: they are settings so a host can tune them on a device.
- The strongest argument against this placement: an API with one consumer enters a core package. It is kept small (plain functions, one data shape) so that changing it later is cheap.
