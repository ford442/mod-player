import { Fragment, createElement, isValidElement, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoundaryFallback } from '../../components/BoundaryFallback';
import { ErrorBoundary, type ErrorBoundaryProps } from '../../components/ErrorBoundary';
import { RenderFaultProbe } from '../../components/RenderFaultProbe';
import { boundaryCopy, resetKeysChanged } from '../../utils/boundaryCopy';
import {
  buildDiagnosticsBundle,
  createMemoryFaultStore,
  flushFaultWrites,
  setFaultStoreForTests,
} from '../../utils/faultReport';
import { getInjectedRenderFault, injectRenderFault, subscribeRenderFault } from '../../utils/renderFaultInjection';

/**
 * The error-boundary contract (#564). There is no DOM here, so this drives the class the way React
 * does — `getDerivedStateFromError` → `componentDidCatch` → `render` → `componentDidUpdate` — and
 * inspects what it returns. Real React, a real DOM and a real render error are in
 * scripts/boundary-smoke.mjs (every boundary, on a production build).
 */
const props = (over: Partial<ErrorBoundaryProps> = {}): ErrorBoundaryProps => ({
  id: 'panel:test',
  kind: 'panel',
  label: 'Test panel',
  children: createElement('div', null, 'child'),
  ...over,
});

/** An instance whose setState applies synchronously, the way a committed update would. */
function mount(p: ErrorBoundaryProps) {
  const boundary = new ErrorBoundary(p);
  boundary.setState = ((patch: Partial<{ error: Error | null }>) => {
    boundary.state = { ...boundary.state, ...patch } as typeof boundary.state;
  }) as typeof boundary.setState;
  return boundary;
}
const asElement = (node: unknown): ReactElement => {
  if (!isValidElement(node)) throw new Error('expected a React element');
  return node;
};

beforeEach(() => {
  setFaultStoreForTests(createMemoryFaultStore());
  injectRenderFault(null);
});
afterEach(() => {
  setFaultStoreForTests(null);
  injectRenderFault(null);
});

describe('ErrorBoundary', () => {
  it('turns a thrown value into state, wrapping non-Errors', () => {
    const e = new Error('boom');
    expect(ErrorBoundary.getDerivedStateFromError(e).error).toBe(e);
    const wrapped = ErrorBoundary.getDerivedStateFromError('a string');
    expect(wrapped.error).toBeInstanceOf(Error);
    expect(wrapped.error?.message).toBe('a string');
  });

  it('renders its children after a probe, without adding a DOM element', () => {
    const out = asElement(mount(props()).render());
    expect(out.type).toBe(Fragment);
    const kids = (out.props as { children: unknown[] }).children;
    expect(asElement(kids[0]).type).toBe(RenderFaultProbe);
    expect((asElement(kids[0]).props as { id: string }).id).toBe('panel:test');
    expect(asElement(kids[1]).type).toBe('div');
  });

  it('shows the recovery fallback, with the boundary identity, once an error is caught', () => {
    const boundary = mount(props({ id: 'visualizer', kind: 'visualizer', label: 'Visualizer' }));
    const error = new Error('render failed');
    boundary.state = ErrorBoundary.getDerivedStateFromError(error);
    const out = asElement(boundary.render());
    expect(out.type).toBe(BoundaryFallback);
    expect(out.props).toMatchObject({ id: 'visualizer', kind: 'visualizer', label: 'Visualizer', error });
    expect((out.props as { reset: unknown }).reset).toBe(boundary.reset);
  });

  it('lets a boundary supply its own fallback (the transport shows a working Play/Pause/Stop)', () => {
    const fallback = vi.fn(() => createElement('section', null, 'safe mode'));
    const boundary = mount(props({ fallback }));
    const error = new Error('x');
    boundary.state = { error };
    expect(asElement(boundary.render()).type).toBe('section');
    expect(fallback).toHaveBeenCalledWith({ error, reset: boundary.reset });
  });

  it('"Try again" clears the error so the subtree renders again', () => {
    const boundary = mount(props());
    boundary.state = { error: new Error('x') };
    boundary.reset();
    expect(boundary.state.error).toBeNull();
    expect(asElement(boundary.render()).type).toBe(Fragment);
  });

  it('records the caught error as a react-error fault, so "Copy diagnostics" includes it', async () => {
    const boundary = mount(props({ id: 'visualizer' }));
    boundary.componentDidCatch(new Error('shader pipeline exploded'), { componentStack: '' });
    await flushFaultWrites();
    const bundle = await buildDiagnosticsBundle();
    expect(bundle.faults).toHaveLength(1);
    expect(bundle.faults[0]).toMatchObject({ kind: 'react-error', source: 'boundary:visualizer', message: expect.stringContaining('shader pipeline exploded') });
  });

  it('asks the server whether a newer build is live when the caught error is a failed chunk', async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, json: async () => ({ sha: 'b'.repeat(40) }) }));
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('window', { location: { pathname: '/' } });
    try {
      const boundary = mount(props({ id: 'lazy:library' }));
      boundary.componentDidCatch(new Error('render failed'), { componentStack: '' });
      expect(fetchSpy).not.toHaveBeenCalled();
      boundary.componentDidCatch(new TypeError('Failed to fetch dynamically imported module: x'), { componentStack: '' });
      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
      expect((fetchSpy.mock.calls[0] as unknown as [string])[0]).toMatch(/version\.json/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('retries by itself when a reset key changes (a new shader), and not otherwise', () => {
    const boundary = mount(props({ resetKeys: ['v0.30b'] }));
    boundary.state = { error: new Error('x') };
    boundary.componentDidUpdate(props({ resetKeys: ['v0.30b'] }));
    expect(boundary.state.error).not.toBeNull();

    Object.assign(boundary, { props: props({ resetKeys: ['v0.36'] }) }); // React hands a class component new props this way
    boundary.componentDidUpdate(props({ resetKeys: ['v0.30b'] }));
    expect(boundary.state.error).toBeNull();
  });

  it('does not touch a healthy subtree when its reset keys change', () => {
    const boundary = mount(props({ resetKeys: ['b'] }));
    const spy = vi.spyOn(boundary, 'setState');
    boundary.componentDidUpdate(props({ resetKeys: ['a'] }));
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('resetKeysChanged', () => {
  it('compares by length and Object.is, treating a missing list as empty', () => {
    expect(resetKeysChanged(undefined, undefined)).toBe(false);
    expect(resetKeysChanged(['a'], ['a'])).toBe(false);
    expect(resetKeysChanged(['a'], ['b'])).toBe(true);
    expect(resetKeysChanged(['a'], ['a', 'b'])).toBe(true);
    expect(resetKeysChanged(undefined, ['a'])).toBe(true);
    expect(resetKeysChanged([NaN], [NaN])).toBe(false);
  });
});

describe('boundary wording', () => {
  const err = new Error('boom');

  it('says what still works for each kind, and puts Reload first only when the whole page is the problem', () => {
    const root = boundaryCopy('root', 'The player', err);
    expect(root.reloadFirst).toBe(true);
    for (const kind of ['visualizer', 'transport', 'panel', 'lazy'] as const) {
      expect(boundaryCopy(kind, 'Thing', err).reloadFirst, kind).toBe(false);
    }
    expect(boundaryCopy('visualizer', 'Visualizer', err).body).toMatch(/audio is unaffected/i);
    expect(boundaryCopy('transport', 'Transport', err).body).toMatch(/Play, pause and stop below still work/);
    expect(boundaryCopy('panel', 'The side panels', err).body).toMatch(/rest of the player keeps working/);
  });

  it('explains a failed lazy chunk as an out-of-date page and leads with Reload', () => {
    const chunk = new TypeError('Failed to fetch dynamically imported module: https://x/assets/SongMap-abc.js');
    for (const kind of ['lazy', 'panel', 'visualizer'] as const) {
      const copy = boundaryCopy(kind, 'The song map', chunk);
      expect(copy.title).toBe("The song map couldn't be loaded");
      expect(copy.body).toMatch(/newer version/i);
      expect(copy.body).toMatch(/keeps playing/i);
      expect(copy.reloadFirst).toBe(true);
    }
  });

  it('offers "Try again" for render errors but not for a failed chunk (React.lazy caches the rejection)', () => {
    const chunk = new TypeError('Failed to fetch dynamically imported module: x');
    for (const kind of ['root', 'visualizer', 'transport', 'panel', 'lazy'] as const) {
      expect(boundaryCopy(kind, 'Thing', err).canRetry, kind).toBe(true);
      expect(boundaryCopy(kind, 'Thing', chunk).canRetry, kind).toBe(false);
    }
  });

  it('never shows raw error text to the user', () => {
    const leaky = new Error('Cannot read properties of undefined (reading "secretField")');
    for (const kind of ['root', 'visualizer', 'transport', 'panel', 'lazy'] as const) {
      const copy = boundaryCopy(kind, 'Thing', leaky);
      expect(copy.title + copy.body).not.toContain('secretField');
    }
  });
});

describe('render fault injection', () => {
  it('notifies subscribers and clears', () => {
    const seen = vi.fn();
    const off = subscribeRenderFault(seen);
    injectRenderFault('visualizer');
    expect(getInjectedRenderFault()).toBe('visualizer');
    injectRenderFault(null);
    expect(getInjectedRenderFault()).toBeNull();
    expect(seen).toHaveBeenCalledTimes(2);
    off();
    injectRenderFault('x');
    expect(seen).toHaveBeenCalledTimes(2);
  });
});
