# zodal-views: where the reasoning lives

Read this when a decision in the views, selection, bulk-action or trash model looks arbitrary, before changing it. Each line says what the source settles.

## The model

- [docs/views-selection.md](https://github.com/i2mint/zodal/blob/main/docs/views-selection.md): the four types (`Query`, `Selection`, `Ordering`, `Membership`), why ordering is a separate layer, why a playlist and a smart playlist are the same type, the terminology table, the two defaults, and the selection and saved-view stores.
- [i2mint/zodal#154](https://github.com/i2mint/zodal/issues/154): why views, selection and collections are one model; the types in core.
- [i2mint/zodal#155](https://github.com/i2mint/zodal/issues/155): the saved-view store (no autosave, versioned writes, overlays, URL state) and the selection state on core `Selection`. Its reviews' deferred points: [#185](https://github.com/i2mint/zodal/issues/185) (selection) and [#187](https://github.com/i2mint/zodal/issues/187) (views).
- [i2mint/zodal#156](https://github.com/i2mint/zodal/issues/156): soft delete by default, `withTrash`, and why the Undo of a bulk move is one `restore` call.
- [docs/migration/v0.3-selection.md](https://github.com/i2mint/zodal/blob/main/docs/migration/v0.3-selection.md): what changed for code that read `rowSelection` by index.

## Bulk actions and Undo

- [acture `selection` module](https://github.com/i2mint/acture/blob/main/packages/core/src/selection.ts) (its header comment) and [i2mint/acture#86](https://github.com/i2mint/acture/issues/86): selection commands, the per-item gate shown before the click, one Undo step for a whole bulk action, the confirmation bound to what was asked.
- [undo-toast](https://github.com/thorwhalen/undo-toast) (`npx undo-toast advise <preset>`): when to offer Undo, when to confirm, and for how long; why "recoverable by hand" is not Undo.

## Renderers

- [i2mint/zodal-ui-shadcn#39](https://github.com/i2mint/zodal-ui-shadcn/issues/39): the view switcher's presentation rule (chips, menu, sidebar), the selection banner, the action bar and the Trash view.

## Not settled yet

- Combining two views or mappings without precedence: [i2mint/zodal-dials#52](https://github.com/i2mint/zodal-dials/issues/52).
