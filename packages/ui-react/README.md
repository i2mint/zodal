# @zodal/ui-react

> Not on npm yet: the package is `private` until its first, deliberate publish (zodal#23). Use it from the monorepo meanwhile.

The React binding for zodal forms: `SchemaForm` draws a whole form from a zodal collection, `SchemaField` one field, each with the component your renderer registry picks. It knows no component library, so the same binding serves `@zodal/ui-shadcn` or any other React renderer set.

```bash
npm install @zodal/ui-react @zodal/core @zodal/ui react zod
```

## Quick start

```tsx
import { z } from 'zod';
import { defineCollection } from '@zodal/core';
import { createShadcnRegistry } from '@zodal/ui-shadcn';
import { SchemaForm } from '@zodal/ui-react';

const settings = defineCollection(z.object({ name: z.string(), size: z.enum(['s', 'm', 'l']) }));
const registry = createShadcnRegistry();

function SettingsForm({ value, onChange }) {
  return <SchemaForm collection={settings} value={value} onChange={onChange} registry={registry} />;
}
```

A field added to the schema appears with no change to the form. `onChange(next, { name, value })` gets the whole next value and which field changed; changes made in one tick compose. Each field sits in a `<div class="zodal-field" data-field="<name>">`; labels and help text are the renderers' own.

## Details

- **The registry** comes from the `registry` prop or from the nearest `<RendererRegistryProvider registry={...}>`; with neither, rendering throws an error saying so.
- **`SchemaForm` props**: `mode` (`'edit'` by default; `'create'` surfaces the fields `toFormConfig` shows on create), `fields` (only these, in this order), `adjust(config, value)` (change a field's config from the current value: disable one, relabel options), `errors` (messages by field name, passed to the renderer and drawn under the field; `drawErrors={false}` for a renderer set that draws its own; messages are not live regions, see the focus rules below; pass a new object after each validation, and when validation is asynchronous clear it as the submit starts; several `SchemaForm`s in one `<form>` take the same object), `context` (extra render context, e.g. `suggest` or `history`), `fallback` (drawn when the registry has nothing better than a catch-all, such as a read-only input: a JSON editor, say), `idPrefix` (one per form when two forms of one schema share a page), `as` and `className` for the wrapper (`as="form"` does not reload the page on Enter).
- **Focus after a failed submit**: in a `<form>`, the first invalid control gets the focus, so a screen reader reads its message; if it already had the focus, nothing is announced, so show a summary where that matters. Errors that arrive late count too, unless the person has gone on (typed, clicked, pressed a key) or something outside the form, other than the button that submitted, has the focus. Keep the `SchemaForm` mounted while the host validates: a spinner in its place ends the wait. A control of your own beside it needs `aria-invalid` and a message in `errors`; a cover that neither gives the focus back nor renders the form again when it goes leaves the focus where it is. Call `focusFirstInvalid(root)` yourself for a form saved some other way, one submitted from a menu or dialog that hands the focus to its own trigger, or one that asks "Sure?" before it validates: there, the click on Yes counts as going on.
- **`SchemaField`** draws one field from its `config` (a `toFormConfig` entry) and `affordance`, with `value` and `onChange`. It resolves with `formFieldAffordance(affordance, config)`, so the widget `toFormConfig` chose (a closed choice's select, for instance) reaches the renderer testers.
- **`resolveFormField(registry, config, affordance)`** returns the renderer a field gets without rendering it, for tests.
- **`useFormConfigs(collection, { mode, fields })`** is the memoised config list `SchemaForm` uses, for hosts that lay out fields themselves.

Part of [zodal](https://github.com/i2mint/zodal); why it is its own package: [ADR 0002](../../docs/adr/0002-react-form-binding-package.md).
