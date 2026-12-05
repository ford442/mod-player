import type { ReactNode } from 'react';
import { BoundaryFallback } from './BoundaryFallback';
import { ErrorBoundary } from './ErrorBoundary';
import { MinimalTransport } from './MinimalTransport';

/**
 * The error boundaries the page chrome is built from (#564). The PlayerEngine is mounted by App,
 * above all of these, so a render error in any one of them leaves audio running and the others
 * usable. Each wraps a region of ChromeLayout; none adds a DOM element (a boundary renders its
 * children directly), so the invariant page tree ChromeLayout documents is unchanged.
 */

/** The visualizer (PerformanceStage). A new shader clears its error, so picking another is a way out. */
export function VisualizerBoundary({ shaderFile, children }: { shaderFile: string; children: ReactNode }) {
  return (
    <ErrorBoundary id="visualizer" kind="visualizer" label="Visualizer" resetKeys={[shaderFile]}>
      {children}
    </ErrorBoundary>
  );
}

/** The transport bar. Its fallback is a working Play / Pause / Stop, so audio stays controllable. */
export function TransportBoundary({ children }: { children: ReactNode }) {
  return (
    <ErrorBoundary
      id="transport"
      kind="transport"
      label="Transport"
      fallback={({ error, reset }) => (
        <BoundaryFallback id="transport" kind="transport" label="Transport" error={error} reset={reset}>
          <MinimalTransport />
        </BoundaryFallback>
      )}
    >
      {children}
    </ErrorBoundary>
  );
}

/** A side panel or section. `name` becomes the boundary id `panel:<name>`. */
export function PanelBoundary({ name, label, children }: { name: string; label: string; children: ReactNode }) {
  return (
    <ErrorBoundary id={`panel:${name}`} kind="panel" label={label}>
      {children}
    </ErrorBoundary>
  );
}
