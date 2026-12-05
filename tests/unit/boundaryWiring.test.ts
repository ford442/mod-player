import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Static guards for the error-boundary wiring (#564): which regions are wrapped, and that no lazy
 * component can reach the screen without a boundary. Behaviour is in errorBoundary.test.ts (the
 * contract) and scripts/boundary-smoke.mjs (a real render error in every boundary, in Chromium).
 */
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
/** Source without comments, so the prose that explains a rule cannot satisfy or trip it. */
const code = (rel: string) => read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const SKIP = new Set(['node_modules', 'dist', '.git', 'tests', 'scripts', 'public', 'archive', 'docs', '.claude', '_codeql_detected_source_root', 'wasm', 'shaders']);
function sources(dir = ROOT, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) sources(full, out);
    else if (/\.tsx?$/.test(entry)) out.push(relative(ROOT, full).split('\\').join('/'));
  }
  return out;
}

describe('where the boundaries are', () => {
  it('wraps the whole app in the root boundary', () => {
    const index = code('index.tsx');
    expect(index).toMatch(/<ErrorBoundary id="root" kind="root"[^>]*>[\s\S]*<App \/>[\s\S]*<\/ErrorBoundary>/);
  });

  it('wraps the visualizer (reset by shader), the transport (with the safe-mode fallback) and each panel region', () => {
    const chrome = code('components/ChromeLayout.tsx');
    expect(chrome).toMatch(/<VisualizerBoundary shaderFile=\{shaderFile\}>\s*<PerformanceStage[^>]*\/>\s*<\/VisualizerBoundary>/);
    expect(chrome).toMatch(/<TransportBoundary>\s*<TransportBar \/>\s*<\/TransportBoundary>/);
    for (const [name, inner] of [
      ['controls', 'Header'],
      ['side', 'SidePanelGrid'],
      ['editor', 'PatternEditorSection'],
      ['library', 'LibraryAndPlaylistSection'],
    ] as const) {
      expect(chrome, name).toMatch(new RegExp(`<PanelBoundary name="${name}"[^>]*>[\\s\\S]*?<${inner}[\\s\\S]*?</PanelBoundary>`));
    }

    const boundaries = code('components/ChromeBoundaries.tsx');
    expect(boundaries).toMatch(/id="visualizer" kind="visualizer"[^>]*resetKeys=\{\[shaderFile\]\}/);
    expect(boundaries).toMatch(/id="transport"[\s\S]*<MinimalTransport \/>/);
    expect(boundaries).toMatch(/id=\{`panel:\$\{name\}`\}/);
  });

  it('keeps the chrome\'s invariant page tree: boundaries add no wrapper element', () => {
    const boundary = code('components/ErrorBoundary.tsx');
    // The healthy render is a fragment: the probe, then the children.
    expect(boundary).toMatch(/<>\s*<RenderFaultProbe id=\{id\} \/>\s*\{children\}\s*<\/>/);
  });

  it('puts the 3D shell behind its own boundary, with a way back to the 2D player', () => {
    const shell = code('app/App3DModeShell.tsx');
    expect(shell).toContain('id="lazy:3d"');
    expect(shell).toMatch(/Back to the 2D player/);
  });

  it('shows the update banner outside every boundary, next to the toasts', () => {
    expect(code('App.tsx')).toMatch(/<ToastStack[^>]*\/>\s*<UpdateBanner \/>/);
  });

  it('starts the build-update watcher only in production builds', () => {
    const pwa = code('app/usePwaRegistration.ts');
    expect(pwa).toMatch(/if \(!import\.meta\.env\.PROD\) return;\s*const stopWatching = installBuildUpdateWatcher\(\);/);
    expect(pwa).toMatch(/updateViaCache: 'none'/);
  });

  it('asks for a service worker update itself, not chained on register() (#564)', () => {
    const pwa = code('app/usePwaRegistration.ts');
    expect(pwa).toMatch(/void requestServiceWorkerUpdate\(\);/);
    // register() stayed pending for 30 s+ in Chromium on a page that was already playing; update() did not.
    expect(pwa).not.toMatch(/\.register\([^)]*\)\s*\.then\(/);
  });
});

describe('lazy components', () => {
  const lazyFiles = sources().filter((f) => /\blazy\(/.test(code(f)));

  it('finds the lazy call sites it is meant to guard', () => {
    expect(lazyFiles).toEqual(
      expect.arrayContaining([
        'components/LazyPanels.tsx',
        'components/SongMapLazy.tsx',
        'components/MidiOutPanelLazy.tsx',
        'components/fx/FxRackPanelLazy.tsx',
        'app/App3DViewLazy.tsx',
      ]),
    );
  });

  it('never renders a React.lazy component outside a boundary', () => {
    for (const file of lazyFiles) {
      // App3DViewLazy only defines the lazy handle; its one consumer is checked below.
      if (file === 'app/App3DViewLazy.tsx') continue;
      expect(code(file), `${file} uses lazy() without LazyBoundary`).toMatch(/<LazyBoundary\b/);
    }
    // The 3D view is rendered by the shell, inside the lazy:3d ErrorBoundary + Suspense.
    const consumers = sources().filter((f) => /from '\.\/App3DViewLazy'|from '\.\.\/app\/App3DViewLazy'/.test(code(f)));
    expect(consumers).toEqual(['app/App3DModeShell.tsx']);
    expect(code('app/App3DModeShell.tsx')).toMatch(/<ErrorBoundary[\s\S]*<Suspense[\s\S]*<App3DView/);
  });

  it('gives every lazy boundary its own id (a duplicate would make injection and bug reports ambiguous)', () => {
    const ids: string[] = [];
    for (const file of sources()) {
      for (const m of code(file).matchAll(/<(?:Lazy|Error)Boundary\b[^>]*?\bid="([^"]+)"/g)) ids.push(m[1]!);
    }
    expect(ids.length).toBeGreaterThanOrEqual(8);
    expect(new Set(ids).size, `duplicate boundary ids in ${ids.join(', ')}`).toBe(ids.length);
  });

  it('keeps the off-screen panels out of static imports (components/LazyPanels.tsx owns them)', () => {
    const panels = ['PatternEditor', 'LibraryPanel', 'LibraryBrowser', 'InstrumentPanel', 'InstrumentInspector', 'ExportPanel', 'HardwareMovingHead'];
    for (const file of sources()) {
      if (file === 'components/LazyPanels.tsx') continue;
      const text = code(file);
      for (const panel of panels) {
        const own = file === `components/${panel}.tsx`;
        expect(text, `${file} statically imports ${panel}`).not.toMatch(new RegExp(`import\\s*\\{[^}]*\\b${panel}\\b[^}]*\\}\\s*from\\s*['"]\\./${panel}['"]`));
        void own;
      }
    }
  });
});
