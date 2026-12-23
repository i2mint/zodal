/**
 * @zodal/ui-react — the React binding between zodal's headless form generators and a
 * renderer registry: `SchemaField` draws one field, `SchemaForm` a whole form.
 *
 * Every React host used to write this glue itself (`toFormConfig` → `formFieldAffordance`
 * → `registry.resolve(..., { mode: 'form' })` → render with `{ field, config, context,
 * affordance }`), and the copies drifted (zodal#73 gap 7, zodal#83). The binding knows no
 * component library: the registry is an argument (or comes from a `RendererRegistryProvider`),
 * so `@zodal/ui-shadcn`, `@zodal/ui-vanilla`-style sets, or an MUI set all get the same one.
 *
 * Written with `createElement`, not JSX, so the package needs no JSX transform.
 */

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  type ComponentType,
  type ReactElement,
  type RefObject,
  type ReactNode,
} from 'react';
import type { ResolvedFieldAffordance } from '@zodal/core';
import {
  PRIORITY,
  formFieldAffordance,
  toFormConfig,
  type FieldHistoryStore,
  type FieldRenderProps,
  type FormFieldConfig,
  type RendererContext,
  type RendererRegistry,
  type SuggestionSource,
} from '@zodal/ui';

/** A registry of React components, as `createShadcnRegistry()` returns. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- renderers' props vary by field
export type ReactRendererRegistry = RendererRegistry<ComponentType<any>>;

/** The parts of a zodal collection (`defineCollection`'s result) the binding reads. */
export interface FormCollection {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the schema type is the host's
  schema: any;
  fieldAffordances: Record<string, ResolvedFieldAffordance>;
}

/** Extra render context for every field; `mode` is always `'form'`. */
export interface FormRenderContext {
  /** Where tag-like widgets get suggestions (see `RendererContext.suggest`). */
  suggest?: SuggestionSource;
  /** Where fields with history read and write past values (see `RendererContext.history`). */
  history?: FieldHistoryStore;
  /** Any host key a renderer set reads (widget options...). */
  [key: string]: unknown;
}

// ============================================================================
// The registry, from a prop or a provider
// ============================================================================

const RegistryContext = createContext<ReactRendererRegistry | null>(null);

/** Makes `registry` the one every `SchemaField` / `SchemaForm` below uses when not given one. */
export function RendererRegistryProvider({
  registry,
  children,
}: {
  registry: ReactRendererRegistry;
  children?: ReactNode;
}): ReactElement {
  return createElement(RegistryContext.Provider, { value: registry }, children);
}

/** The registry to render with: `registry` if given, else the nearest provider's. */
export function useRendererRegistry(registry?: ReactRendererRegistry): ReactRendererRegistry {
  const provided = useContext(RegistryContext);
  const resolved = registry ?? provided;
  if (!resolved) {
    throw new Error(
      'No renderer registry: pass `registry` (e.g. createShadcnRegistry()) or wrap the form in ' +
        '<RendererRegistryProvider registry={...}>.',
    );
  }
  return resolved;
}

// ============================================================================
// SchemaField
// ============================================================================

export interface SchemaFieldProps<V = unknown> {
  /** The field's config, as `toFormConfig` makes it (or as `adjust` changed it). */
  config: FormFieldConfig;
  /** The field's affordance (`collection.fieldAffordances[config.name]`). */
  affordance: ResolvedFieldAffordance;
  value: V;
  onChange: (value: V) => void;
  /** Defaults to the nearest `RendererRegistryProvider`'s. */
  registry?: ReactRendererRegistry;
  context?: FormRenderContext;
  /** A validation message to show. */
  error?: string;
  onBlur?: () => void;
  /** Put before the control's element id by a renderer set that takes one, so two forms on a page share no id. */
  idPrefix?: string;
  /**
   * Drawn when the registry has nothing better than a catch-all for the field (no match, or
   * only renderers at `PRIORITY.FALLBACK` or below, like a read-only input). Default: the
   * registry's own pick, or nothing.
   */
  fallback?: ComponentType<FieldRenderProps<FormFieldConfig>>;
}

/**
 * The renderer a form field resolves to (or `null`): what `SchemaField` draws, and what a
 * test can check without rendering.
 */
export function resolveFormField(
  registry: ReactRendererRegistry,
  config: FormFieldConfig,
  affordance: ResolvedFieldAffordance,
  context: FormRenderContext = {},
): { affordance: ResolvedFieldAffordance; Renderer: ComponentType<FieldRenderProps<FormFieldConfig>> | null } {
  const resolvedAffordance = formFieldAffordance(affordance, config);
  const Renderer = registry.resolve(resolvedAffordance, { ...context, mode: 'form' });
  return { affordance: resolvedAffordance, Renderer };
}

/** Whether the registry's best match for the field is only a catch-all (or nothing). */
function onlyCatchAll(
  registry: ReactRendererRegistry,
  affordance: ResolvedFieldAffordance,
  context: RendererContext,
): boolean {
  const best = registry.explain(affordance, context)[0];
  return !best || best.score <= PRIORITY.FALLBACK;
}

/** One form field, drawn by the component the registry picks for it. */
export function SchemaField<V = unknown>({
  config,
  affordance,
  value,
  onChange,
  registry,
  context,
  error,
  onBlur,
  idPrefix,
  fallback,
}: SchemaFieldProps<V>): ReactElement | null {
  const reg = useRendererRegistry(registry);
  const fullContext: RendererContext = { ...context, mode: 'form' };
  const { affordance: resolved, Renderer } = resolveFormField(reg, config, affordance, context);
  const Component = fallback && onlyCatchAll(reg, resolved, fullContext) ? fallback : Renderer;
  if (!Component) return null;
  const props: FieldRenderProps<FormFieldConfig, V> = {
    field: { value, onChange, name: config.name, ...(onBlur ? { onBlur } : {}) },
    config,
    context: fullContext,
    affordance: resolved,
    disabled: config.disabled,
    required: config.required,
    ...(error !== undefined ? { error } : {}),
    ...(idPrefix !== undefined ? { idPrefix } : {}),
  };
  return createElement(Component as ComponentType<FieldRenderProps<FormFieldConfig, V>>, props);
}

// ============================================================================
// SchemaForm
// ============================================================================

/** What to focus in a field that marks no control, best first; last, what only a script can focus. */
const CONTROLS = [
  ':is(input, select, textarea, [tabindex]:not(button, [contenteditable])):not([aria-hidden="true"], [tabindex="-1"])',
  '[contenteditable]:not([contenteditable="false"], [aria-hidden="true"])',
  '[contenteditable="false"][tabindex]:not([aria-hidden="true"], [tabindex="-1"])', // a read-only editor, after a chip's own editor
  'button:is([role="radio"], [role="combobox"], [role="checkbox"], [role="switch"], [role="option"], [role="slider"], [role="spinbutton"], [aria-haspopup="listbox"]):not([aria-hidden="true"], [tabindex="-1"])',
  'button:not([aria-hidden="true"], [tabindex="-1"])',
  '[tabindex="-1"]:not([aria-hidden="true"])',
];
const INVALID = '[aria-invalid="true"]:not([aria-hidden="true"])';
/** The wrapper `SchemaForm` puts around a field that has an error. */
const INVALID_FIELD = '[data-field][data-invalid]';

/** A radio button that is not checked stands for its group: the checked one of it, if any, which is the group's tab stop. */
function checkedOf(control: HTMLElement): HTMLElement {
  const { type, name, checked, form } = control as HTMLInputElement;
  if (type !== 'radio' || checked || !name) return control;
  const root = control.getRootNode() as Document | ShadowRoot;
  const group = [...root.querySelectorAll<HTMLInputElement>('input[type="radio"]:checked:not(:disabled)')];
  return group.find((radio) => radio.name === name && radio.form === form) ?? control;
}

/**
 * Move focus to the first invalid control under `root`, in page order: a control marked
 * `aria-invalid="true"`, or a control of a field drawn with an error (the marked one first). Of a
 * group of radio buttons, the checked one gets it. A control that does not take focus (disabled,
 * hidden) is passed over, and so is a field that `skip` names (called with the field's name and its
 * wrapper). Returns the control focused, or `null`. `SchemaForm` calls it on a failed submit; call it
 * yourself when the form is not submitted as a `<form>` (a Save button in a toolbar).
 */
export function focusFirstInvalid(
  root: ParentNode,
  { skip = () => false }: { skip?: (field: string, wrapper: HTMLElement) => boolean } = {},
): HTMLElement | null {
  for (const el of root.querySelectorAll<HTMLElement>(`${INVALID}, ${INVALID_FIELD}`)) {
    const field = el.closest<HTMLElement>(INVALID_FIELD);
    if (field && skip(field.dataset.field!, field)) continue;
    const controls =
      el === field
        ? [...el.querySelectorAll<HTMLElement>(INVALID), ...CONTROLS.flatMap((group) => [...el.querySelectorAll<HTMLElement>(group)])]
        : [el];
    for (const control of controls.flatMap((c) => [checkedOf(c), c])) {
      if (!isWithin(control, focused(control))) control.focus(); // a second time would be announced again
      const active = (control.getRootNode() as Document | ShadowRoot).activeElement;
      if (active === control || control.contains(active)) return control; // a composite may hand focus to a child
    }
  }
  return null;
}

/**
 * The form's field configs: `toFormConfig(collection, mode)` without hidden fields, in
 * `order`, or only `fields`, in that order. Memoised on its inputs.
 */
export function useFormConfigs(
  collection: FormCollection,
  { mode = 'edit', fields }: { mode?: 'create' | 'edit'; fields?: readonly string[] } = {},
): FormFieldConfig[] {
  const key = fields?.join('\u0000');
  return useMemo(() => {
    const all = toFormConfig(collection as never, mode).filter((c) => !c.hidden);
    if (!fields) return all;
    const byName = new Map(all.map((c) => [c.name, c]));
    return [...new Set(fields)].flatMap((name) => {
      const config = byName.get(name);
      return config ? [config] : [];
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` stands for `fields`
  }, [collection, mode, key]);
}

/** Which field changed, beside the whole next value. */
export interface FieldChange {
  name: string;
  value: unknown;
}

export interface SchemaFormProps<T extends Record<string, unknown>> {
  collection: FormCollection;
  value: T;
  /**
   * Called with the whole next value when one field changes, and which field it was.
   * Changes made in one tick compose (each builds on the previous one, not on the last render).
   */
  onChange: (next: T, change: FieldChange) => void;
  /** Which fields `toFormConfig` surfaces. Default `'edit'`. */
  mode?: 'create' | 'edit';
  /** Only these fields, in this order. Default: every visible field, in `order`. */
  fields?: readonly string[];
  /** Changes a field's config from the current value (disable one, relabel options). */
  adjust?: (config: FormFieldConfig, value: T) => FormFieldConfig;
  registry?: ReactRendererRegistry;
  context?: FormRenderContext;
  /** Validation messages by field name: passed to the renderer, and drawn under the field. */
  errors?: Partial<Record<string, string>>;
  /**
   * Draw each error under its field. Turn off for a renderer set that draws its own. Default true.
   * Messages are not live regions (a form with several errors would read them all at once): in a
   * `<form>`, a failed submit moves focus to the first invalid control instead. A form with no
   * submit event calls `focusFirstInvalid` itself, or announces a summary of its own.
   */
  drawErrors?: boolean;
  fallback?: ComponentType<FieldRenderProps<FormFieldConfig>>;
  /** Passed to every field (see `SchemaFieldProps.idPrefix`): give each form of one schema on a page its own. */
  idPrefix?: string;
  /** The element around the fields. Default `'div'`; with `'form'`, submitting (Enter) does not reload the page. */
  as?: string;
  className?: string;
}

/**
 * A whole form from a zodal collection: one `SchemaField` per field. A field added to the
 * schema appears with no change to the host. Each field sits in a wrapper carrying
 * `data-field="<name>"`, for styling and tests; labels are the renderers' own.
 *
 * When the `<form>` (this one, or one around it) is submitted and ends with `errors`, focus moves
 * to the first invalid control ({@link focusFirstInvalid}). Errors that arrive later count for that
 * submit until the user types, presses a key or the pointer, and not while something outside the
 * form has the focus, so neither a check made while typing nor a slow answer takes the focus from
 * someone who went on.
 * Pass a new `errors` object when validation has run again; a host that validates asynchronously
 * clears `errors` when the submit starts, or a submit that passes still moves focus to an old error.
 */
export function SchemaForm<T extends Record<string, unknown>>({
  collection,
  value,
  onChange,
  mode = 'edit',
  fields,
  adjust,
  registry,
  context,
  errors,
  drawErrors = true,
  fallback,
  idPrefix,
  as = 'div',
  className,
}: SchemaFormProps<T>): ReactElement {
  const reg = useRendererRegistry(registry);
  const configs = useFormConfigs(collection, { mode, fields });
  // The latest value, advanced by each change, so two changes in one tick compose.
  const latest = useRef(value);
  latest.current = value;
  const errorIdBase = useId();
  const { rootRef, onEdit } = useFocusOnFailedSubmit(errors, as);
  const children = configs.map((base) => {
    const affordance = collection.fieldAffordances[base.name];
    if (!affordance) return null;
    const config = adjust ? adjust(base, value) : base;
    const error = errors?.[base.name];
    const errorId = `${errorIdBase}-error-${base.name}`;
    return createElement(
      'div',
      {
        key: base.name,
        className: 'zodal-field',
        'data-field': base.name,
        ...(error ? { 'data-invalid': '' } : {}),
        // A group described by the message, for a renderer that does not link its control to it.
        ...(error && drawErrors ? { role: 'group', 'aria-label': config.label, 'aria-describedby': errorId } : {}),
      },
      createElement(SchemaField, {
        config,
        affordance,
        value: value[base.name],
        onChange: (next: unknown) => {
          const whole = { ...latest.current, [base.name]: next } as T;
          latest.current = whole;
          onEdit(base.name);
          onChange(whole, { name: base.name, value: next });
        },
        registry: reg,
        context,
        error,
        idPrefix,
        fallback,
      }),
      error && drawErrors
        ? createElement('p', { id: errorId, className: 'zodal-field-error' }, error)
        : null,
    );
  });
  const formProps =
    as === 'form' ? { onSubmit: (event: { preventDefault(): void }) => event.preventDefault() } : {};
  return createElement(as, { ref: rootRef, className: className ?? 'zodal-form', ...formProps }, children);
}

/** What the `SchemaForm`s of one `<form>` know together about its last submit. */
interface SubmitFocus {
  /** There was a submit, and the user did nothing since: errors that arrive are its own. */
  awaiting: boolean;
  /** A control is losing the focus: what it commits now was typed before. */
  leaving: boolean;
  /** The focus was to be moved and could not be (something outside the form has it, or no control takes it): look again when that changes. */
  held: boolean;
  /** Each `SchemaForm` the form has now, by its element's ref: its errors, and its fields edited since those last changed (their error may be an old one). */
  sections: Map<RefObject<HTMLElement | null>, { errors: Errors; edited: Set<string> }>;
  /** What had the focus at the submit (a button outside the form, say). */
  from: Element | null;
  /** The button that submitted, where it was, and when (as `Event.timeStamp`). */
  submitted: { by: Element | null; isGuess?: boolean; box?: DOMRect; at: number };
  /** The control focused for this submit. */
  control: HTMLElement | null;
  /** The element that then had the focus: the control, or one inside it. */
  placed: Element | null;
  /** The focus is being moved here, not by the user. */
  placing: boolean;
}
type Errors = Partial<Record<string, string>> | undefined;
const submitFocus = new WeakMap<Element, SubmitFocus>();

/** The element that has the focus, looked for in the form's own root (a closed one too), then in the page and its open shadow roots. */
function focused(form: Element): Element | null {
  let active = (form.getRootNode() as Document | ShadowRoot).activeElement ?? form.ownerDocument.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}
/** Is `node` inside `control`, shadow roots included? */
function isWithin(control: Element, node: Node | null): boolean {
  for (let at = node; at; at = at.parentNode ?? (at as Partial<ShadowRoot>).host ?? null) if (at === control) return true;
  return false;
}

/** What a person does to move the focus. */
const USER_ACTS = ['pointerdown', 'keydown'] as const;
/** How soon a second click, or a second Enter, counts as the same one, in ms. */
const DOUBLE_PRESS = 500;
/** Keys that do nothing alone: the start of a switch to another window, for one. */
const MODIFIERS = new Set(['Alt', 'AltGraph', 'CapsLock', 'Control', 'Fn', 'Meta', 'OS', 'Shift']);
/** Is this the submit's own click or Enter once more, which says nothing of the user going on? */
function isSamePress({ by, isGuess, box, at }: SubmitFocus['submitted'], event: Event): boolean {
  const { key, clientX: x, clientY: y } = event as KeyboardEvent & PointerEvent;
  const isSoon = event.timeStamp - at < DOUBLE_PRESS;
  if (key === 'Enter' && isSoon) return true;
  if (by && (isSoon || !isGuess) && isWithin(by, (event.composedPath()[0] ?? event.target) as Node | null)) return key === undefined || key === 'Enter' || key === ' ';
  // A button the host has disabled may let the pointer through to what is behind it, or be gone.
  return !!box?.width && isSoon && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
}
/** Has nothing in particular the focus: the page, or an element around the form, such as a dialog that keeps the focus in? */
const isNowhere = (form: Element, active: Element | null): boolean => !active || isWithin(active, form);
/** Did the control that was given the focus hand it to one inside it, rather than the user move it there? */
const isHandedOn = ({ control }: SubmitFocus, active: Element | null): boolean => !!control && isWithin(control, active);

/**
 * Focus the first invalid control after a submit that ends with errors. The listener is on the
 * `<form>`, this one or the host's around the fields.
 *
 * At the submit, `errors` may still be the previous ones, and stay so while a host validates
 * asynchronously. So the choice is made when new `errors` come, and once the event is over (they may
 * be the same ones: a host that validates in its handler has rendered by then), an error on a field edited since `errors` last changed is not
 * trusted, and when other `errors` arrive the choice is made again, unless the user did something
 * meanwhile (typed, pressed a key or the pointer, moved the focus), or something outside the form
 * has the focus.
 */
function useFocusOnFailedSubmit(errors: Errors, as: string) {
  const rootRef = useRef<HTMLElement>(null);
  const latest = useRef(errors);

  /** The form around the fields, and what is known of its submits. */
  const formOf = useCallback((): { form: HTMLElement; state: SubmitFocus } | undefined => {
    const form = rootRef.current?.closest('form');
    if (!form) return undefined;
    const state = submitFocus.get(form) ?? { awaiting: false, leaving: false, held: false, sections: new Map(), from: null, submitted: { by: null, at: 0 }, control: null, placed: null, placing: false };
    submitFocus.set(form, state);
    if (!state.sections.has(rootRef)) state.sections.set(rootRef, { errors: latest.current, edited: new Set() });
    return { form, state };
  }, []);

  const tryFocus = useCallback((): void => {
    const { form, state } = formOf() ?? {};
    if (!form || !state?.awaiting) return;
    const active = focused(form);
    if (isHandedOn(state, active)) state.placed = active;
    const isMoved = !isNowhere(form, active) && active !== (state.placed ?? state.from);
    // The user moved on where no event is seen: inside a shadow root, or into an iframe.
    if (isMoved && (state.placed || (active!.tagName === 'IFRAME' && isWithin(form, active)))) {
      state.awaiting = false;
      return;
    }
    // Something outside the form took the focus since the submit: a dialog it opened keeps it, a
    // "Saving..." cover may give it back.
    state.held = isMoved && !isWithin(form, active);
    if (state.held) return;
    if (![...state.sections.values()].some(({ errors: e, edited }) => Object.entries(e ?? {}).some(([name, message]) => message && !edited.has(name)))) return;
    /** An old error: its field was edited, in the section it is in, since that one's errors changed. */
    const isStale = (name: string, wrapper: HTMLElement): boolean =>
      [...state.sections].some(([section, { edited }]) => edited.has(name) && !!section.current?.contains(wrapper));
    // From the form, so that two sections of one form agree on which control is first.
    state.placing = true;
    const control = focusFirstInvalid(form, { skip: isStale });
    if (control) [state.control, state.placed] = [control, focused(form)];
    else state.held = true; // none takes it now: fields still disabled while the host saves, say
    state.placing = false;
  }, [formOf]);

  useEffect(() => {
    if (latest.current !== errors) formOf()?.state.sections.set(rootRef, { errors, edited: new Set() }); // not when a section mounts
    latest.current = errors;
    tryFocus();
  }, [errors, formOf, tryFocus]);

  // A cover that goes away tells only by the render that removes it.
  useEffect(() => {
    if (formOf()?.state.held) tryFocus();
  });

  useEffect(() => {
    const { form, state } = formOf() ?? {};
    if (!form || !state) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onSubmit = (event: Event): void => {
      state.control = state.placed = null;
      state.from = focused(form);
      // A script that submits names no button: then the one that has the focus, as after a click on it.
      const { submitter } = event as SubmitEvent;
      const by = submitter ?? (state.from?.matches('button, [role="button"], input[type="submit"]') ? state.from : null);
      state.submitted = { by, isGuess: !submitter, box: by?.getBoundingClientRect(), at: event.timeStamp };
      state.awaiting = true; // from here on, whatever the user does ends it
      state.held = false;
      clearTimeout(timer);
      timer = setTimeout(tryFocus);
    };
    // Typing anywhere in the form ends the wait: errors that come of it never take the focus.
    const onInput = (): void => void (state.awaiting = false);
    const onFocus = (): void => {
      if (state.held) tryFocus(); // given back?
      if (!state.placed || state.placing) return;
      const active = focused(form);
      if (isHandedOn(state, active)) state.placed = active;
      else if (!isNowhere(form, active)) state.awaiting = false; // the user moved on
    };
    // So does pressing a key or the pointer: the user goes on. Not a key held down since the submit,
    // nor the submit's own click or Enter once more.
    const onAct = (event: Event): void => {
      const { key, repeat } = event as KeyboardEvent;
      if (repeat || MODIFIERS.has(key) || isSamePress(state.submitted, event)) return;
      state.awaiting = false;
    };
    const onBlur = (event: Event): void => {
      const to = (event as FocusEvent).relatedTarget as Element | null;
      if (!state.placing && to?.closest('[data-field]') && isWithin(form, to)) return; // the user went to another field
      state.leaving = true;
      setTimeout(() => (state.leaving = false));
    };
    const doc = form.ownerDocument;
    doc.addEventListener('focusin', onFocus);
    const tree = form.getRootNode(); // a blur within a shadow root is not seen outside it
    tree.addEventListener('blur', onBlur, true);
    for (const type of USER_ACTS) doc.addEventListener(type, onAct, true);
    form.addEventListener('submit', onSubmit);
    form.addEventListener('input', onInput);
    return () => {
      clearTimeout(timer);
      state.sections.delete(rootRef);
      if (state.sections.size === 0) state.awaiting = false; // what comes next is another form's
      doc.removeEventListener('focusin', onFocus);
      tree.removeEventListener('blur', onBlur, true);
      for (const type of USER_ACTS) doc.removeEventListener(type, onAct, true);
      form.removeEventListener('submit', onSubmit);
      form.removeEventListener('input', onInput);
    };
  }, [as, formOf, tryFocus]);

  const onEdit = (name: string): void => {
    const state = formOf()?.state;
    if (!state) return;
    if (!state.leaving) state.awaiting = false;
    state.sections.get(rootRef)!.edited.add(name);
  };
  return { rootRef, onEdit };
}
