import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Header } from '../../components/Header';
import {
  PatternDisplayDebugPanel,
  type PatternDisplayDebugPanelProps,
} from '../../components/PatternDisplayDebugPanel';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

const BASE_PROPS: PatternDisplayDebugPanelProps = {
  debugPanelOpen: false,
  activeBackend: 'webgpu',
  debugInfo: { layoutMode: 'NONE', errors: [], uniforms: {} },
  debugBloomLayer: -1,
  bloomLayerLabel: null,
};
const panel = (props: Partial<PatternDisplayDebugPanelProps>) =>
  renderToStaticMarkup(createElement(PatternDisplayDebugPanel, { ...BASE_PROPS, ...props }));

describe('#559 debug button', () => {
  it('is not rendered without a handler (public builds)', () => {
    expect(panel({})).toBe('');
  });

  it('is rendered with a handler (test profile)', () => {
    expect(panel({ onOpenDebug: () => {} })).toContain('aria-label="Open debug panel"');
  });

  it('gives way to the open panel', () => {
    const html = panel({ onOpenDebug: () => {}, debugPanelOpen: true });
    expect(html).not.toContain('aria-label="Open debug panel"');
    expect(html).toContain('PatternDisplay Debug');
  });

  it('gets its handler only outside public mode', () => {
    const stage = read('components/PerformanceStage.tsx');
    expect(stage).toContain('const showDevSurface = !IS_PUBLIC_MODE;');
    expect(stage).toMatch(/\.\.\.\(showDevSurface \? \{[^}]*onOpenDebug:/);
    expect(stage.match(/onOpenDebug/g)).toHaveLength(1);
  });
});

describe('#559 first screen', () => {
  it('names the app as the release notes do', () => {
    expect(renderToStaticMarkup(createElement(Header, { status: 'Ready' }))).toMatch(/<h1[^>]*>XASM-1 Player<\/h1>/);
  });

  it('keeps header, stage and transport in one column, side panels outside it', () => {
    const layout = read('components/ChromeLayout.tsx');
    const order = ['className="first-screen"', '<Header', '<PerformanceStage', '<TransportBar', '<SidePanelGrid']
      .map((s) => layout.indexOf(s));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('sizes the canvas from its container, so the backing store cannot feed back into layout', () => {
    const display = read('components/PatternDisplay.tsx');
    expect(display).toContain('className="pattern-canvas-fit"');
    expect(display).not.toMatch(/fit-content|(width|height): 'auto'/);
    expect(read('index.css')).toMatch(/\.pattern-canvas-fit \{\s*container-type: size;/);
  });
});
