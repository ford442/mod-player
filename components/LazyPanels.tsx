import { lazy, type ComponentProps } from 'react';
import { LazyBoundary } from './LazyBoundary';

/**
 * Lazy wrappers for the panels that are off screen at first paint (#564): behind a toggle, a closed
 * <details>, a button, or the dev surface. They used to ship in the entry chunk, which had to stay
 * under the initial-JS budget (scripts/verify-bundle-budget.mjs); now each is its own chunk, fetched
 * when it first renders. A chunk that cannot be fetched (typically: a redeploy removed it from the
 * server while this tab stayed open) becomes a recovery panel through LazyBoundary instead of an
 * uncaught render error, and the rest of the player keeps running.
 *
 * Only components are exported (react-refresh); the `lazy()` handles stay module-private.
 */

function PanelPlaceholder({ label }: { label: string }) {
  return (
    <div className="min-h-[3rem] p-3 text-xs opacity-60" role="status" aria-busy="true">
      Loading {label}…
    </div>
  );
}

const PatternEditorImpl = lazy(() => import('./PatternEditor').then((m) => ({ default: m.PatternEditor })));
const LibraryPanelImpl = lazy(() => import('./LibraryPanel').then((m) => ({ default: m.LibraryPanel })));
const LibraryBrowserImpl = lazy(() => import('./LibraryBrowser').then((m) => ({ default: m.LibraryBrowser })));
const InstrumentPanelImpl = lazy(() => import('./InstrumentPanel').then((m) => ({ default: m.InstrumentPanel })));
const InstrumentInspectorImpl = lazy(() =>
  import('./InstrumentInspector').then((m) => ({ default: m.InstrumentInspector })),
);
const ExportPanelImpl = lazy(() => import('./ExportPanel').then((m) => ({ default: m.ExportPanel })));
const HardwareMovingHeadImpl = lazy(() =>
  import('./HardwareMovingHead').then((m) => ({ default: m.HardwareMovingHead })),
);

export function PatternEditorLazy(props: ComponentProps<typeof PatternEditorImpl>) {
  return (
    <LazyBoundary id="lazy:pattern-editor" label="The pattern editor" fallback={<PanelPlaceholder label="pattern editor" />}>
      <PatternEditorImpl {...props} />
    </LazyBoundary>
  );
}

export function LibraryPanelLazy(props: ComponentProps<typeof LibraryPanelImpl>) {
  return (
    <LazyBoundary id="lazy:library" label="The library" fallback={<PanelPlaceholder label="library" />}>
      <LibraryPanelImpl {...props} />
    </LazyBoundary>
  );
}

export function LibraryBrowserLazy(props: ComponentProps<typeof LibraryBrowserImpl>) {
  return (
    <LazyBoundary id="lazy:library-browser" label="The cloud library" fallback={<PanelPlaceholder label="cloud library" />}>
      <LibraryBrowserImpl {...props} />
    </LazyBoundary>
  );
}

export function InstrumentPanelLazy(props: ComponentProps<typeof InstrumentPanelImpl>) {
  return (
    <LazyBoundary id="lazy:instruments" label="The instrument list" fallback={<PanelPlaceholder label="instruments" />}>
      <InstrumentPanelImpl {...props} />
    </LazyBoundary>
  );
}

export function InstrumentInspectorLazy(props: ComponentProps<typeof InstrumentInspectorImpl>) {
  return (
    <LazyBoundary id="lazy:instrument-inspector" label="The instrument list" fallback={<PanelPlaceholder label="list" />}>
      <InstrumentInspectorImpl {...props} />
    </LazyBoundary>
  );
}

export function ExportPanelLazy(props: ComponentProps<typeof ExportPanelImpl>) {
  return (
    <LazyBoundary id="lazy:export" label="Export" fallback={<PanelPlaceholder label="export" />}>
      <ExportPanelImpl {...props} />
    </LazyBoundary>
  );
}

export function HardwareMovingHeadLazy(props: ComponentProps<typeof HardwareMovingHeadImpl>) {
  return (
    <LazyBoundary id="lazy:moving-head" label="The moving-head guide">
      <HardwareMovingHeadImpl {...props} />
    </LazyBoundary>
  );
}
