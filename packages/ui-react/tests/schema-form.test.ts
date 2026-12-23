/**
 * SchemaField / SchemaForm: the shared React binding of toFormConfig + resolve (zodal#83).
 * The registry here is a tiny fake, so the binding is tested with no component library.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { createElement, act, useState, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { z } from 'zod';
import { defineCollection } from '@zodal/core';
import { PRIORITY, createRendererRegistry, toFormConfig, type FieldRenderProps, type FormFieldConfig } from '@zodal/ui';
import {
  RendererRegistryProvider,
  SchemaField,
  SchemaForm,
  focusFirstInvalid,
  resolveFormField,
  type ReactRendererRegistry,
} from '../src/index.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const schema = z.object({
  name: z.string().max(20),
  size: z.enum(['s', 'm', 'l']),
  count: z.number(),
  secretNote: z.string().optional(),
});
const collection = defineCollection(schema, { fields: { secretNote: { hidden: true } } } as never);

type Props = FieldRenderProps<FormFieldConfig>;

function TextInput({ field, config, error }: Props) {
  return createElement('input', {
    'data-widget': 'text',
    name: config.name,
    maxLength: config.maxLength,
    value: String(field.value ?? ''),
    'data-error': error,
    onChange: (e: { target: { value: string } }) => field.onChange(e.target.value),
  });
}

function SelectInput({ field, config }: Props) {
  return createElement('select', { 'data-widget': 'select', name: config.name, value: String(field.value ?? ''), onChange: () => {} });
}

function ReadOnly({ config }: Props) {
  return createElement('output', { 'data-widget': 'readonly', name: config.name });
}

function makeRegistry(): ReactRendererRegistry {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const registry = createRendererRegistry<ComponentType<any>>();
  registry.register({ name: 'TextInput', tester: (a, c) => (c.mode === 'form' && a.zodType === 'string' ? 10 : -1), renderer: TextInput });
  registry.register({ name: 'SelectInput', tester: (a, c) => (c.mode === 'form' && a.editWidget === 'select' ? 50 : -1), renderer: SelectInput });
  // A catch-all, as renderer sets have (shadcn's ReadOnlyInput): `fallback` must still win over it.
  registry.register({ name: 'ReadOnly', tester: (_a, c) => (c.mode === 'form' ? PRIORITY.FALLBACK : -1), renderer: ReadOnly });
  return registry;
}

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(element: ReturnType<typeof createElement>, inShadow = false) {
  host = document.createElement('div');
  document.body.appendChild(host);
  const el = inShadow ? host.attachShadow({ mode: 'open' }).appendChild(document.createElement('div')) : host;
  root = createRoot(el);
  act(() => root!.render(element));
  return el;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('SchemaForm', () => {
  it('draws one field per visible schema field, picked by the registry', () => {
    const html = renderToStaticMarkup(
      createElement(SchemaForm, { collection, value: { name: 'a', size: 'm', count: 1 }, onChange: () => {}, registry: makeRegistry() }),
    );
    expect(html).toContain('data-field="name"');
    expect(html).toContain('data-widget="text"');
    // The closed choice is drawn by the select: the config's widget reaches the tester (formFieldAffordance).
    expect(html).toMatch(/data-field="size"><select data-widget="select"/);
    // No specific renderer for a number: the registry's catch-all. Hidden fields never appear.
    expect(html).toContain('data-field="count"><output data-widget="readonly"');
    expect(html).not.toContain('secretNote');
  });

  it('passes the config through, so renderers see schema facts like maxLength', () => {
    const html = renderToStaticMarkup(
      createElement(SchemaForm, { collection, value: {}, onChange: () => {}, registry: makeRegistry(), fields: ['name'] }),
    );
    expect(html).toContain('maxLength="20"');
  });

  it('writes the whole next value when a field changes', () => {
    const seen: unknown[] = [];
    const el = mount(
      createElement(SchemaForm, {
        collection,
        value: { name: 'a', size: 'm', count: 1 },
        onChange: (next: unknown) => seen.push(next),
        registry: makeRegistry(),
      }),
    );
    const input = el.querySelector('input[name="name"]') as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setValue.call(input, 'ab');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(seen).toEqual([{ name: 'ab', size: 'm', count: 1 }]);
  });

  it('composes two changes made in one tick, and says which field changed', () => {
    const seen: unknown[][] = [];
    let fire: Array<(v: unknown) => void> = [];
    const Capture = ({ field }: Props) => {
      fire.push(field.onChange as (v: unknown) => void);
      return null;
    };
    const registry = makeRegistry();
    registry.register({ name: 'Capture', tester: () => 999, renderer: Capture });
    mount(
      createElement(SchemaForm, {
        collection,
        value: { name: 'a', size: 'm', count: 1 },
        onChange: (next: unknown, change: unknown) => seen.push([next, change]),
        registry,
        fields: ['name', 'count'],
      }),
    );
    const [setName, setCount] = fire.slice(-2);
    act(() => {
      setName('x');
      setCount(2);
    });
    expect(seen.at(-1)).toEqual([{ name: 'x', size: 'm', count: 2 }, { name: 'count', value: 2 }]);
  });

  it('draws errors under their fields, and as a form does not reload on submit', () => {
    const el = mount(
      createElement(SchemaForm, {
        collection,
        value: {},
        onChange: () => {},
        registry: makeRegistry(),
        fields: ['name'],
        errors: { name: 'Required' },
        as: 'form',
      }),
    );
    const message = el.querySelector('.zodal-field-error')!;
    expect(message.textContent).toBe('Required');
    expect(el.querySelector('[role="alert"]')).toBeNull();
    const group = el.querySelector('[data-field="name"]')!;
    expect([group.getAttribute('role'), group.getAttribute('aria-label')]).toEqual(['group', 'Name']);
    expect(group.getAttribute('aria-describedby')).toBe(message.id);
    const submit = new Event('submit', { bubbles: true, cancelable: true });
    act(() => {
      el.querySelector('form')!.dispatchEvent(submit);
    });
    expect(submit.defaultPrevented).toBe(true);
  });

  describe('a failed submit (#199)', () => {
    type Errors = Partial<Record<string, string>>;
    type Host = { validate: () => Errors | Promise<Errors>; around?: boolean; sections?: string[][]; initial?: Errors; registry?: ReturnType<typeof makeRegistry>; inShadow?: boolean };
    /** A host that validates on submit: `validate` gives the errors, now or later. */
    function mountHost({ validate, around = false, sections = [['size', 'name', 'count']], initial = {}, registry = makeRegistry(), inShadow = false }: Host) {
      let current: Record<string, unknown> = {};
      let setErrors!: (e: Errors) => void;
      let render!: () => void;
      const Host = () => {
        const [errors, set] = useState<Errors>(initial);
        const [value, setValue] = useState<Record<string, unknown>>({ name: '', size: 'm', count: 1 });
        current = value;
        setErrors = set;
        render = () => setValue((v) => ({ ...v }));
        const forms = sections.map((fields, key) =>
          createElement(SchemaForm, { key, collection, value, onChange: setValue, registry, fields, errors, fallback: TextInput, as: around ? 'div' : 'form' }),
        );
        const onSubmit = (e: { preventDefault(): void }) => {
          e.preventDefault();
          const found = validate();
          if (found instanceof Promise) void found.then((x) => act(() => set(x)));
          else set(found);
        };
        return createElement(around ? 'form' : 'div', { onSubmit }, createElement('button', { type: 'button' }), createElement('input', { name: 'own' }), forms);
      };
      const el = mount(createElement(Host), inShadow);
      const field = (name: string) => el.querySelector<HTMLElement>(`[name="${name}"]`)!;
      return {
        el,
        field,
        button: el.querySelector('button')!,
        commits: () => current.name,
        setErrors: (e: Errors) => act(() => setErrors(e)),
        render: () => act(() => render()),
        submit: () =>
          act(async () => {
            el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await new Promise((done) => setTimeout(done, 5));
          }),
        type: (name: string, text: string) =>
          act(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(name), text);
            field(name).dispatchEvent(new Event('input', { bubbles: true }));
          }),
      };
    }

    it('focuses the first invalid control, for its own form and for one around it, each time', async () => {
      for (const around of [false, true]) {
        const { submit, field, button } = mountHost({ around, validate: () => ({ name: 'Required' }) });
        await submit();
        expect(document.activeElement).toBe(field('name'));
        button.focus();
        await submit(); // the same errors again
        expect(document.activeElement).toBe(field('name'));
      }
    });

    it.each([['at once', <T,>(x: T) => x], ['later', <T,>(x: T) => Promise.resolve(x)]] as const)('goes by the errors of this submit, not the last one (validated %s)', async (_n, answer) => {
      let next: Errors = { name: 'Required' };
      const { submit, field, type, button } = mountHost({ validate: () => answer(next) as Errors });
      await submit();
      expect(document.activeElement).toBe(field('name'));
      type('name', 'x');
      button.focus();
      next = { count: 'Too small' };
      await submit();
      expect(document.activeElement).toBe(field('count'));
      type('count', '2');
      button.focus();
      next = {};
      await submit();
      expect(document.activeElement).toBe(button);
    });

    it('validated later: a choice made on an old error is made again when the errors arrive, unless the user moved on', async () => {
      let next: Errors = { name: 'Required unless the count is 2' };
      const { submit, field, type, button } = mountHost({ validate: () => new Promise<Errors>((done) => setTimeout(() => done(next), 2)) });
      await submit();
      expect(document.activeElement).toBe(field('name'));
      type('count', '2');
      button.focus();
      next = { size: 'Taken' };
      await submit(); // `name`, not edited, still shows its old error at first
      expect(document.activeElement).toBe(field('size'));
      type('count', '3');
      next = { count: 'Too small' };
      const done = submit();
      field('name').focus();
      await done;
      expect(document.activeElement).toBe(field('count')); // nothing was placed yet: this submit's error
    });

    /** A submit answered when `answer` is called; `name` keeps an old error, so the focus is put there first. */
    const mountSlow = async (more: Partial<Host> = {}) => {
      let answer: (e: Errors) => void = () => {};
      let next: Errors | undefined = { name: 'Required' };
      const host = mountHost({ validate: () => next ?? new Promise<Errors>((done) => (answer = done)), ...more });
      await host.submit();
      host.button.focus();
      next = undefined;
      await host.submit();
      expect(document.activeElement).toBe(host.field('name'));
      return { ...host, answer: (e: Errors) => act(async () => answer(e)) };
    };

    it('a user who moved the focus during the wait keeps it, also when they came back; one who edited too', async () => {
      const left = await mountSlow();
      left.button.focus();
      await left.answer({ count: 'Too small' });
      expect(document.activeElement).toBe(left.button);

      const back = await mountSlow();
      back.button.focus();
      back.field('name').focus();
      await back.answer({ count: 'Too small' });
      expect(document.activeElement).toBe(back.field('name'));

      const typed = await mountSlow();
      typed.type('name', 'x');
      await typed.answer({ count: 'Too small' });
      expect(document.activeElement).toBe(typed.field('name'));
    });

    it('what a control commits as it loses the focus does not end the wait; what it changes later does (#237)', async () => {
      let change = (_value: string): void => {};
      let isCovered = false;
      /** Commits when it loses the focus, as to a "Saving..." cover; else it tells of a change by `onChange` alone, as an editor in an iframe does. */
      const CommitsOnBlur = ({ field, config }: Props) => {
        if (config.name === 'name') change = field.onChange;
        return createElement('input', { name: config.name, defaultValue: '', onBlur: () => isCovered && field.onChange('typed before the submit') });
      };
      const registry = makeRegistry();
      registry.register({ name: 'CommitsOnBlur', tester: () => 999, renderer: CommitsOnBlur });
      const covered = await mountSlow({ registry });
      isCovered = true;
      act(() => covered.field('name').blur());
      expect(covered.commits()).toBe('typed before the submit');
      await covered.answer({ size: 'Taken' });
      expect(document.activeElement).toBe(covered.field('size'));

      isCovered = false;
      const typing = await mountSlow({ registry });
      isCovered = true;
      act(() => typing.field('name').blur());
      await act(async () => new Promise((done) => setTimeout(done)));
      act(() => change('typed since'));
      await typing.answer({ size: 'Taken' });
      expect(document.activeElement).not.toBe(typing.field('size'));
    });

    it.each([
      ['a cover takes the focus', false, 'size'],
      ['a cover takes the focus, all in one shadow root', true, 'size'],
      ['the person goes to another field, as a screen reader does: no key, no pointer', false, 'count'],
    ])('a control commits as it loses the focus, and %s (#237)', async (_what, inShadow, focused) => {
      const CommitsOnBlur = ({ field, config }: Props) =>
        createElement('input', { name: config.name, defaultValue: '', onBlur: () => config.name === 'name' && field.onChange('typed before the submit') });
      const registry = makeRegistry();
      registry.register({ name: 'CommitsOnBlur', tester: () => 999, renderer: CommitsOnBlur });
      let answer: (e: Errors) => void = () => {};
      const { field, submit, commits } = mountHost({ registry, inShadow, validate: () => new Promise<Errors>((done) => (answer = done)) });
      const tree = field('name').getRootNode() as Document | ShadowRoot;
      act(() => field('name').focus());
      await submit();
      const cover = document.createElement('div');
      cover.tabIndex = -1;
      (inShadow ? tree : document.body).appendChild(cover);
      act(() => (focused === 'count' ? field('count') : cover).focus());
      expect(commits()).toBe('typed before the submit');
      cover.remove();
      await act(async () => answer({ size: 'Taken' }));
      expect(tree.activeElement).toBe(field(focused));
    });

    it('a control that loses the focus by being disabled during the wait is not the user moving on', async () => {
      const { field, answer } = await mountSlow();
      (field('name') as HTMLInputElement).disabled = true;
      field('name').blur();
      await answer({ count: 'Too small' });
      expect(document.activeElement).toBe(field('count'));
    });

    it('the wait ends with the fields it was for: another record in the same form takes no focus', async () => {
      const Host = ({ id }: { id: string }) =>
        createElement('form', null, createElement('button', { type: 'button' }), createElement(SchemaForm, { key: id, collection, value: {}, onChange: () => {}, registry: makeRegistry(), fields: ['name'], errors: id === '2' ? { name: 'Required' } : {} }));
      const el = document.createElement('div');
      document.body.append(el);
      const root = createRoot(el);
      await act(async () => root.render(createElement(Host, { id: '1' })));
      await act(async () => {
        el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await new Promise((done) => setTimeout(done, 5));
      });
      el.querySelector('button')!.focus();
      await act(async () => root.render(createElement(Host, { id: '2' })));
      expect(document.activeElement).toBe(el.querySelector('button'));
      await act(async () => root.unmount());
      el.remove();
    });

    /** A host whose record and sections change by props, rendered under `parent`; its form is the host's. */
    async function mountRecord(parent: Element | ShadowRoot) {
      const el = document.createElement('div');
      parent.append(el);
      const root = createRoot(el);
      const Host = ({ keys, errors }: { keys: string[]; errors: Errors }) =>
        createElement('form', null, keys.map((key) => createElement(SchemaForm, { key, collection, value: {}, onChange: () => {}, registry: makeRegistry(), fallback: TextInput, fields: key === 'more' ? ['size'] : ['name', 'count'], errors })));
      const field = (name: string) => el.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
      return {
        field,
        render: (keys: string[], errors: Errors = {}) => act(async () => root.render(createElement(Host, { keys, errors }))),
        submit: () =>
          act(async () => {
            el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await new Promise((done) => setTimeout(done, 5));
          }),
        type: (name: string) =>
          act(() => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(name), 'x');
            field(name).dispatchEvent(new Event('input', { bubbles: true }));
          }),
        unmount: async () => {
          await act(async () => root.unmount());
          el.remove();
        },
      };
    }

    it('edits of one record say nothing about the next; those of a form that gains or loses a section stay known', async () => {
      const next = await mountRecord(document.body);
      const same: Errors = { name: 'Required' };
      await next.render(['1'], same);
      next.type('name');
      await next.render(['2'], same);
      await next.submit();
      expect(document.activeElement).toBe(next.field('name'));
      await next.unmount();

      const grows = await mountRecord(document.body);
      await grows.render(['1'], same);
      grows.type('name');
      await grows.render(['1', 'more'], same); // a section mounts: `name` still shows its old error
      await grows.submit();
      expect(document.activeElement).toBe(document.body);
      await grows.render(['1'], same); // and one goes, with the wait still on
      await grows.render(['1'], { count: 'Too small' });
      expect(document.activeElement).toBe(grows.field('count'));
      await grows.unmount();
    });

    it('a user who moved where the document hears no focusin keeps the focus: a shadow root, an iframe', async () => {
      const host = document.createElement('div');
      document.body.append(host);
      const shadow = host.attachShadow({ mode: 'open' });
      const inside = await mountRecord(shadow);
      await inside.render(['1', 'more'], {});
      await inside.submit();
      await inside.render(['1', 'more'], { name: 'Required' });
      expect(shadow.activeElement).toBe(inside.field('name'));
      inside.field('size').focus();
      await inside.render(['1', 'more'], { count: 'Too small' });
      expect(shadow.activeElement).toBe(inside.field('size'));
      await inside.unmount();
      host.remove();

      const shut = document.createElement('div');
      document.body.append(shut);
      const closed = shut.attachShadow({ mode: 'closed' });
      const hidden = await mountRecord(closed);
      await hidden.render(['1', 'more'], {});
      await hidden.submit();
      await hidden.render(['1', 'more'], { count: 'Too small' });
      hidden.field('size').focus();
      await hidden.render(['1', 'more'], { name: 'Required' });
      expect(closed.activeElement).toBe(hidden.field('size'));
      await hidden.unmount();
      shut.remove();

      const outer = document.createElement('div');
      document.body.append(outer);
      const around = outer.attachShadow({ mode: 'open' });
      const inner = document.createElement('div');
      const beside = document.createElement('input');
      around.append(inner, beside);
      const nested = await mountRecord(inner.attachShadow({ mode: 'open' }));
      await nested.render(['1'], {});
      await nested.submit();
      await nested.render(['1'], { count: 'Too small' });
      expect(inner.shadowRoot!.activeElement).toBe(nested.field('count'));
      beside.focus(); // out of the form's own root, into the one around it
      await nested.render(['1'], { name: 'Required' });
      expect(around.activeElement).toBe(beside);
      await nested.unmount();
      outer.remove();

      const deaf = (e: Event) => e.stopImmediatePropagation();
      const page = await mountRecord(document.body);
      await page.render(['1', 'more'], {});
      await page.submit();
      await page.render(['1', 'more'], { name: 'Required' });
      window.addEventListener('focusin', deaf, true); // as for an iframe, which only becomes the active element
      page.field('size').focus();
      await page.render(['1', 'more'], { count: 'Too small' });
      window.removeEventListener('focusin', deaf, true);
      expect(document.activeElement).toBe(page.field('size'));
      await page.unmount();
    });

    it('a control that hands the focus to one inside it still holds it; the user pressing a key or the pointer there does not', async () => {
      for (const inShadow of [false, true]) {
        for (const acts of [false, true]) {
          const host = document.createElement('div');
          document.body.append(host);
          const root = inShadow ? host.attachShadow({ mode: 'open' }) : host;
          const el = document.createElement('div');
          root.append(el);
          const radios = createElement('div', { tabIndex: 0, id: 'group' }, createElement('input', { id: 'option', tabIndex: -1 }));
          const Input = ({ config }: { config: { name: string } }) => (config.name === 'count' ? radios : createElement('input', { id: config.name }));
          const form = createRoot(el);
          const render = (errors: Record<string, string>) =>
            act(async () => form.render(createElement('form', null, createElement(SchemaForm, { collection, value: {}, onChange: () => {}, registry: createRendererRegistry<ComponentType<any>>(), fallback: Input as ComponentType<any>, errors }))));
          const focusedId = () => (inShadow ? host.shadowRoot! : document).activeElement?.id;
          await render({});
          await act(async () => {
            el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await new Promise((done) => setTimeout(done, 5));
          });
          await render({ count: 'Pick one' });
          expect(focusedId()).toBe('group');
          const option = el.querySelector<HTMLElement>('#option')!;
          if (acts) option.dispatchEvent(new Event('pointerdown', { bubbles: true, composed: true }));
          option.focus();
          await render({ count: 'Pick one' });
          await render({ name: 'Required' });
          expect(focusedId(), `shadow ${inShadow}, user ${acts}`).toBe(acts ? 'option' : 'name');
          await act(async () => form.unmount());
          host.remove();
        }
      }
    });

    const press = (target: EventTarget, type: 'pointerdown' | 'keydown', init: KeyboardEventInit = {}) =>
      target.dispatchEvent(type === 'keydown' ? new KeyboardEvent(type, { bubbles: true, composed: true, ...init }) : new Event(type, { bubbles: true, composed: true }));

    it('a click or a key after the submit ends the wait; a held key, a modifier, another click on the submit button do not (#212)', async () => {
      const cases: [string, (host: Awaited<ReturnType<typeof mountSlow>>) => void, boolean][] = [
        ['a click elsewhere', () => press(document.body, 'pointerdown'), true],
        ['a key', ({ field }) => press(field('name'), 'keydown', { key: 'Escape' }), true],
        ['Enter held down', ({ field }) => press(field('name'), 'keydown', { key: 'Enter', repeat: true }), false],
        ['Tab on the submit button', ({ button }) => press(button, 'keydown', { key: 'Tab' }), true],
        ['switching windows', ({ field }) => press(field('name'), 'keydown', { key: 'Alt' }), false],
      ];
      for (const [what, act_, ends] of cases) {
        const host = await mountSlow();
        act_(host);
        await host.answer({ count: 'Too small' });
        expect(document.activeElement, what).toBe(host.field(ends ? 'name' : 'count'));
        host.el.remove();
      }
      const { el, field, setErrors } = mountHost({ validate: () => ({}) });
      const send = el.querySelector('form')!.appendChild(document.createElement('button'));
      await act(async () => {
        el.querySelector('form')!.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: send }));
        await new Promise((done) => setTimeout(done, 5));
      });
      press(send, 'pointerdown');
      setErrors({ count: 'Too small' });
      expect(document.activeElement).toBe(field('count'));
    });

    it('a second click where the submit button was does not end the wait; a click or a Tab there later does (#212)', async () => {
      const box = { left: 10, right: 90, top: 10, bottom: 30, width: 80, height: 20 } as DOMRect;
      const at = (x: number) => new MouseEvent('pointerdown', { bubbles: true, clientX: x, clientY: 20 });
      for (const [what, act_, ends] of [
        ['a second click', () => document.body.dispatchEvent(at(50)), false],
        ['a click beside it', () => document.body.dispatchEvent(at(150)), true],
        ['a click there much later', () => { const e = at(50); Object.defineProperty(e, 'timeStamp', { value: e.timeStamp + 5000 }); document.body.dispatchEvent(e); }, true],
        ['Tab on the button', (send: Element) => press(send, 'keydown', { key: 'Tab' }), true],
        ['a second Enter, on the page', () => press(document.body, 'keydown', { key: 'Enter' }), false],
        ['Enter on the button', (send: Element) => press(send, 'keydown', { key: 'Enter' }), false],
      ] as [string, (send: Element) => void, boolean][]) {
        const { el, field, setErrors } = mountHost({ validate: () => ({}) });
        const send = el.querySelector('form')!.appendChild(document.createElement('button'));
        send.getBoundingClientRect = () => box;
        send.focus(); // submitted by a script: no `submitter`
        await act(async () => {
          el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          await new Promise((done) => setTimeout(done, 5));
        });
        act_(send);
        setErrors({ count: 'Too small' });
        expect(document.activeElement, what).toBe(ends ? send : field('count'));
        el.remove();
      }
    });

    it('a key pressed before a slow host is done with the submit counts (#212)', async () => {
      const { el, setErrors, button } = mountHost({ validate: () => ({}) });
      button.focus();
      await act(async () => {
        el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await new Promise((done) => setTimeout(done));
      });
      await act(async () => {
        el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Tab' }));
        await new Promise((done) => setTimeout(done, 5));
      });
      setErrors({ count: 'Too small' });
      expect(document.activeElement).toBe(button);
    });

    it('the focus on an element around the form, or on a cover that gives it back, does not end the wait (#212)', async () => {
      for (const around of [true, false]) {
        const { el, submit, field, setErrors } = mountHost({ validate: () => ({}) });
        const cover = around ? el : document.body.appendChild(document.createElement('div'));
        cover.tabIndex = -1;
        const done = submit();
        cover.focus();
        await done;
        if (!around) cover.blur();
        setErrors({ count: 'Too small' });
        expect(document.activeElement, `around ${around}`).toBe(field('count'));
        cover.remove();
      }
    });

    it('a cover that still has the focus when the errors arrive: it moves once the cover is gone or gives it back (#212)', async () => {
      for (const how of ['removed', 'gives it back', 'clicked away']) {
        const { el, submit, field, setErrors, render, button } = mountHost({ validate: () => ({}) });
        const cover = document.body.appendChild(document.createElement('button'));
        button.focus();
        const done = submit();
        cover.focus();
        await done;
        setErrors({ count: 'Too small' });
        expect(document.activeElement, how).toBe(cover);
        if (how === 'removed') {
          cover.remove();
          render(); // the errors stay the same
        } else {
          if (how === 'clicked away') press(cover, 'pointerdown');
          act(() => button.focus());
        }
        expect(document.activeElement, how).toBe(how === 'clicked away' ? button : field('count'));
        cover.remove();
        el.remove();
      }
    });

    it('fields enabled one render after the errors: the focus moves then, once (#212)', async () => {
      const { el, submit, field, setErrors, render, button } = mountHost({ validate: () => ({}) });
      button.focus();
      await submit();
      const fields = [...el.querySelectorAll('input')];
      const focus = vi.spyOn(field('count'), 'focus');
      for (const x of fields) x.disabled = true;
      setErrors({ count: 'Too small' });
      expect(document.activeElement).toBe(button);
      for (const x of fields) x.disabled = false;
      focus.mockClear();
      render();
      expect(document.activeElement).toBe(field('count'));
      render();
      expect(focus).toHaveBeenCalledTimes(1);
      focus.mockRestore();
      const at = mountHost({ validate: () => ({ name: 'Required' }) });
      const once = vi.spyOn(at.field('name'), 'focus');
      await at.submit(); // validated at once: chosen as the errors come, and again once the event is over
      expect(document.activeElement).toBe(at.field('name'));
      expect(once).toHaveBeenCalledTimes(1);
    });

    it('a shortcut that submits while another button has the focus: a later click on that button ends the wait (#212)', async () => {
      const { el, field, setErrors, button } = mountHost({ validate: () => ({}) });
      button.focus();
      const submitEvent = new Event('submit', { bubbles: true, cancelable: true });
      Object.defineProperty(submitEvent, 'timeStamp', { value: performance.now() - 5000 });
      await act(async () => {
        el.querySelector('form')!.dispatchEvent(submitEvent);
        await new Promise((done) => setTimeout(done, 5));
      });
      press(button, 'pointerdown');
      setErrors({ count: 'Too small' });
      expect(document.activeElement).toBe(button);
      expect(document.activeElement).not.toBe(field('count'));
    });

    it("the form's own invalid control gets the focus when only its error is new; an iframe the user went into keeps it (#212)", async () => {
      const el = document.body.appendChild(document.createElement('div'));
      const root = createRoot(el);
      const render = (errors: Errors) =>
        act(async () =>
          root.render(
            createElement('form', null, createElement('input', { id: 'own', 'aria-invalid': errors.own ? true : undefined }), createElement('iframe', { tabIndex: 0 }), createElement('button', { type: 'submit' }), createElement(SchemaForm, { collection, value: {}, onChange: () => {}, registry: makeRegistry(), fields: ['name'], errors })),
          ),
        );
      const submit = () =>
        act(async () => {
          el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
          await new Promise((done) => setTimeout(done, 5));
        });
      await render({});
      el.querySelector('button')!.focus();
      await submit();
      await render({ own: 'Required' });
      expect(document.activeElement?.id).toBe('own');
      el.querySelector('button')!.focus();
      await render({});
      await submit();
      el.querySelector('iframe')!.focus();
      expect(document.activeElement?.tagName).toBe('IFRAME');
      await render({ own: 'Required' });
      expect(document.activeElement?.tagName).toBe('IFRAME');
      await act(async () => root.unmount());
      el.remove();
    });

    it('two sections with fields of the same names keep their edits apart (#212)', async () => {
      const el = document.body.appendChild(document.createElement('div'));
      const root = createRoot(el);
      const render = (b: Errors) =>
        act(async () => root.render(createElement('form', null, ['billing', 'shipping'].map((key) => createElement(SchemaForm, { key, collection, value: {}, onChange: () => {}, registry: makeRegistry(), fields: ['name'], idPrefix: key, ...(key === 'shipping' ? { errors: b } : {}) })))));
      const none = {};
      await render(none);
      const [billing, shipping] = el.querySelectorAll('input');
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(billing, 'x');
        billing!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await new Promise((done) => setTimeout(done, 5));
      });
      await render({ name: 'Required' });
      expect(document.activeElement).toBe(shipping);
      await act(async () => root.unmount());
      el.remove();
    });

    it('a late error takes no focus from what the submit opened outside the form; a button outside it may have submitted (#212)', async () => {
      const outside = document.body.appendChild(document.createElement('button'));
      const dialog = document.body.appendChild(document.createElement('input'));
      for (const opens of [true, false]) {
        const { submit, field, setErrors } = mountHost({ validate: () => ({}) });
        outside.focus();
        await submit();
        if (opens) dialog.focus();
        setErrors({ count: 'Too small' });
        expect(document.activeElement).toBe(opens ? dialog : field('count'));
      }
      outside.remove();
      dialog.remove();
    });

    it('a group of radio buttons gets the focus on the checked one (#212)', () => {
      const el = document.body.appendChild(document.createElement('div'));
      el.innerHTML = `<form><input type="radio" name="size" checked></form>
        <form id="f"><div data-field="size" data-invalid="">${['s', 'm', 'l'].map((v) => `<input type="radio" name="size" value="${v}">`).join('')}</div></form>`;
      const form = el.querySelector<HTMLElement>('#f')!;
      const [s, m] = form.querySelectorAll('input');
      expect(focusFirstInvalid(form)).toBe(s);
      m!.checked = true;
      expect(focusFirstInvalid(form)).toBe(m);
      m!.blur();
      m!.focus = () => {}; // hidden, say
      expect(focusFirstInvalid(form)).toBe(s);
      m!.disabled = true;
      expect(focusFirstInvalid(form)).toBe(s);
      el.remove();
    });

    it('two records shown one after the other beside a static section: an edit of the first says nothing about the second (#212)', async () => {
      const same = { name: 'Required' };
      const page = await mountRecord(document.body);
      await page.render(['1', 'more'], same);
      page.type('name');
      await page.render(['2', 'more'], same);
      await page.submit();
      expect(document.activeElement).toBe(page.field('name'));
      await page.unmount();
    });

    it('sections with errors of their own: when an old error of one clears after a new one of another came, the choice is made again (#212)', async () => {
      const el = document.body.appendChild(document.createElement('div'));
      const root = createRoot(el);
      const render = (a: Errors, b: Errors) =>
        act(async () => root.render(createElement('form', null, [[['name'], a], [['count'], b]].map(([fields, errors], key) => createElement(SchemaForm, { key, collection, value: {}, onChange: () => {}, registry: makeRegistry(), fallback: TextInput, fields: fields as string[], errors: errors as Errors })))));
      const [oldA, newB] = [{ name: 'Required' }, { count: 'Too small' }];
      await render(oldA, {});
      await act(async () => {
        el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await new Promise((done) => setTimeout(done, 5));
      });
      await render(oldA, newB);
      expect(document.activeElement).toBe(el.querySelector('[name="name"]'));
      await render({}, newB);
      expect(document.activeElement).toBe(el.querySelector('[name="count"]'));
      await act(async () => root.unmount());
      el.remove();
    });

    it('sections of one form know of each other\'s edits', async () => {
      let next: Errors = { name: 'Required' };
      const seen: (string | null)[] = [];
      const { el, submit, field, type, button } = mountHost({ around: true, sections: [['name'], ['count', 'size']], validate: () => new Promise<Errors>((done) => setTimeout(() => done(next), 2)) });
      await submit();
      type('name', 'x');
      button.focus();
      el.addEventListener('focusin', (e) => seen.push((e.target as HTMLElement).getAttribute('name')));
      next = { count: 'Too small' };
      await submit();
      expect(document.activeElement).toBe(field('count'));
      expect(seen).toEqual(['count']);
    });

    it('two sections in one form agree on the first control', async () => {
      const { submit, field } = mountHost({ around: true, sections: [['name'], ['count', 'size']], validate: () => ({ name: 'Required', count: 'Too small' }) });
      await submit();
      expect(document.activeElement).toBe(field('name'));
    });

    it('leaves the focus alone when errors come with no submit, or once something has been typed', async () => {
      const { submit, field, setErrors, type, button } = mountHost({ around: true, validate: () => ({}) });
      button.focus();
      setErrors({ name: 'Required' });
      expect(document.activeElement).toBe(button);
      for (const typed of ['name', 'own']) {
        setErrors({});
        await submit(); // passes
        type(typed, 'x');
        setErrors({ name: 'Too short' });
        expect(document.activeElement).toBe(button);
      }
      expect(field('name')).not.toBeNull();
    });

    it('a button that is a tab stop comes after an editor', () => {
      const el = document.createElement('div');
      el.innerHTML = '<div data-field="a" data-invalid="true"><button tabindex="0"></button><div contenteditable="true" tabindex="0"></div></div>';
      document.body.append(el);
      expect(focusFirstInvalid(el)).toBe(el.querySelector('[contenteditable]'));
      el.remove();
    });

    it('a read-only editor, and a button that is a choice, come before a plain button; a chip after its editor', () => {
      const help = '<button tabindex="0">Help</button>';
      for (const html of [
        `${help}<div class="want" contenteditable="false" tabindex="0"></div>`,
        `${help}<button class="want" role="radio" tabindex="0"></button>`,
        `<button class="want" role="combobox"></button>${help}`,
        '<div class="want" contenteditable="true"><span contenteditable="false" tabindex="0">@name</span></div>',
        '<span contenteditable="false" tabindex="0">chip</span><input class="want">',
      ]) {
        const el = document.createElement('div');
        el.innerHTML = `<div data-field="a" data-invalid="true">${html}</div>`;
        document.body.append(el);
        expect(focusFirstInvalid(el)).toBe(el.querySelector('.want'));
        el.remove();
      }
    });

    it('goes in page order, prefers the marked control of a field, and passes over what cannot take focus', () => {
      const root = document.createElement('div');
      root.innerHTML =
        '<div data-field="x" data-invalid><input id="hidden" disabled></div>' +
        '<div data-field="a" data-invalid><input id="a1"><input id="a2" aria-invalid="true"></div>' +
        '<input id="host" aria-invalid="true"><div data-field="b" data-invalid><input id="b"></div>';
      document.body.append(root);
      expect(focusFirstInvalid(root)?.id).toBe('a2');
      expect(focusFirstInvalid(root, { skip: (f) => f === 'a' })?.id).toBe('host');
      root.querySelector('#host')!.remove();
      expect(focusFirstInvalid(root, { skip: (f) => f === 'a' })?.id).toBe('b');
      root.innerHTML = '<div data-field="c" data-invalid><select aria-hidden="true" tabindex="-1"></select><button id="c">Pick</button></div>';
      expect(focusFirstInvalid(root)?.id).toBe('c');
      for (const [inside, id] of [
        ['<button id="bold">B</button><div contenteditable="true" tabindex="0" id="editor"></div>', 'editor'],
        ['<button id="pick">Pick</button><input id="text">', 'text'],
        ['<input tabindex="-1" id="inner"><button id="outer">Pick</button>', 'outer'],
        ['<div tabindex="-1" id="only"></div>', 'only'],
        ['<button>Help</button><button tabindex="0" aria-haspopup="listbox" id="list"></button>', 'list'],
        ['<button>Help</button><button tabindex="0" role="slider" id="slider"></button>', 'slider'],
        ['<input aria-invalid="true" aria-hidden="true" id="native"><button id="shown">Pick</button>', 'shown'],
      ]) {
        root.innerHTML = `<div data-field="c" data-invalid>${inside}</div>`;
        expect(focusFirstInvalid(root)?.id).toBe(id);
      }
      root.replaceChildren();
      expect(focusFirstInvalid(root)).toBeNull();
    });

    it('two forms of one schema share no message id, and fields get the prefix', () => {
      const seen: unknown[] = [];
      const registry = createRendererRegistry<ComponentType<any>>();
      registry.register({ name: 'Probe', tester: () => 10, renderer: (p: { idPrefix?: string }) => (seen.push(p.idPrefix), null) });
      const form = (idPrefix?: string) => createElement(SchemaForm, { key: idPrefix ?? '', collection, value: {}, onChange: () => {}, registry, fields: ['name'], errors: { name: 'x' }, idPrefix });
      const el = mount(createElement('div', null, form('a-'), form()));
      const ids = [...el.querySelectorAll('.zodal-field-error')].map((m) => m.id);
      expect(new Set(ids).size).toBe(2);
      expect(seen).toContain('a-');
      expect(seen).toContain(undefined);
    });
  });

  it('keeps only `fields`, in their order, and applies `adjust` and `errors`', () => {
    const html = renderToStaticMarkup(
      createElement(SchemaForm, {
        collection,
        value: {},
        onChange: () => {},
        registry: makeRegistry(),
        fields: ['size', 'name', 'nope'],
        adjust: (c: FormFieldConfig) => (c.name === 'name' ? { ...c, maxLength: 5 } : c),
        errors: { name: 'Too long' },
      }),
    );
    expect(html.indexOf('data-field="size"')).toBeLessThan(html.indexOf('data-field="name"'));
    expect(html).not.toContain('data-field="count"');
    expect(html).toContain('maxLength="5"');
    expect(html).toContain('data-error="Too long"');
  });

  it('takes the registry from a provider, and says what to do without one', () => {
    const form = createElement(SchemaForm, { collection, value: {}, onChange: () => {}, fields: ['name'] });
    const html = renderToStaticMarkup(createElement(RendererRegistryProvider, { registry: makeRegistry() }, form));
    expect(html).toContain('data-widget="text"');
    expect(() => renderToStaticMarkup(form)).toThrow(/RendererRegistryProvider/);
  });
});

describe('SchemaField', () => {
  const configs = toFormConfig(collection, 'edit');
  const count = configs.find((c) => c.name === 'count')!;

  it('draws the fallback when the registry has only a catch-all', () => {
    const Fallback = ({ config }: Props) => createElement('span', { 'data-fallback': config.name });
    const html = renderToStaticMarkup(
      createElement(SchemaField, {
        config: count,
        affordance: collection.fieldAffordances.count,
        value: 1,
        onChange: () => {},
        registry: makeRegistry(),
        fallback: Fallback,
      }),
    );
    expect(html).toBe('<span data-fallback="count"></span>');
  });

  it('resolveFormField says which renderer a field gets, without rendering', () => {
    const size = configs.find((c) => c.name === 'size')!;
    const { Renderer, affordance } = resolveFormField(makeRegistry(), size, collection.fieldAffordances.size);
    expect(Renderer).toBe(SelectInput);
    expect(affordance.editWidget).toBe('select');
  });
});
