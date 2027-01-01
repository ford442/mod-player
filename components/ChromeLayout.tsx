import { useShallow } from 'zustand/react/shallow';
import { useState, type CSSProperties } from 'react';
import { Header } from './Header';
import { GlobalControlsBar } from './GlobalControlsBar';
import { PerformanceStage } from './PerformanceStage';
import { TransportBar } from './TransportBar';
import { SidePanelGrid } from './SidePanelGrid';
import { PatternEditorSection } from './PatternEditorSection';
import { LibraryAndPlaylistSection } from './LibraryAndPlaylistSection';
import { HardwareMovingHeadLazy } from './LazyPanels';
import { PanelBoundary, TransportBoundary, VisualizerBoundary } from './ChromeBoundaries';
import { moduleFormatsSummary } from '../utils/moduleFormats';
import { usePlayerEngine } from '../hooks/usePlayerEngine';
import { usePlayerUiStore } from '../store/playerUiStore';
import { useDisplayShader } from '../hooks/usePlayerView';
import { useRenderSettings } from '../store/renderSettingsStore';
import { resolvePatternCanvasMetrics } from '../src/renderers/hooks/resolvePatternCanvasMetrics';

export interface ChromeLayoutProps {
  /** See MainLayoutProps.studioDisplayHost — forwarded to PerformanceStage. */
  studioDisplayHost?: HTMLDivElement | null;
}

/**
 * Invariant page tree: chrome wrappers stay mounted; PerformanceStage is always
 * child index 1 of `.first-screen`, the header + stage + transport column that fits the
 * viewport height (index.css, #559). Stage mode is CSS (`data-stage-mode` on MainLayout), not a subtree swap.
 * 3D mode is likewise CSS/overlay (App.tsx renders it as a sibling), never a subtree swap.
 */
export function ChromeLayout({ studioDisplayHost = null }: ChromeLayoutProps = {}) {
  const status = usePlayerEngine((s) => s.status);
  const isModuleLoaded = usePlayerEngine((s) => s.isModuleLoaded);
  const { stageMode } = usePlayerUiStore(useShallow((s) => ({ stageMode: s.stageMode })));
  const [showMovingHead, setShowMovingHead] = useState(false);
  const { shaderFile } = useDisplayShader();
  const { backend, shaderFile: renderedShader, liteMode } = useRenderSettings();
  // Every picker shader is registered, so its size does not depend on the channel count / cell width.
  const canvas = resolvePatternCanvasMetrics(renderedShader, 4, 120, liteMode);

  return (
    <div className="w-full max-w-[1280px]">
      {/* The HTML grid keeps its content height; only a canvas is fitted. */}
      <div
        className="first-screen"
        data-stage-fit={backend === 'html' ? 'content' : 'canvas'}
        style={{
          '--stage-aspect': canvas.width / canvas.height,
          '--stage-natural-height': `${canvas.height}px`,
        } as CSSProperties}
      >
        <div className="stage-chrome" aria-hidden={stageMode}>
          <PanelBoundary name="controls" label="The header and controls">
            <Header status={status} isModuleLoaded={isModuleLoaded} />
            <GlobalControlsBar />
          </PanelBoundary>
        </div>

        <VisualizerBoundary shaderFile={shaderFile}>
          <PerformanceStage studioDisplayHost={studioDisplayHost} />
        </VisualizerBoundary>

        <div className="stage-chrome" aria-hidden={stageMode}>
          <TransportBoundary>
            <TransportBar />
          </TransportBoundary>
        </div>
      </div>

      <div className="stage-chrome" aria-hidden={stageMode}>
        <PanelBoundary name="side" label="The side panels">
          <SidePanelGrid />
        </PanelBoundary>
        <PanelBoundary name="editor" label="The pattern editor">
          <PatternEditorSection />
        </PanelBoundary>
        <PanelBoundary name="library" label="The library and playlist">
          <LibraryAndPlaylistSection />
        </PanelBoundary>
        <div className="mt-8 text-center text-xs">
          <p className="opacity-50">{moduleFormatsSummary()}</p>
          <p className="opacity-50">WebGPU required for visualization.</p>
          <button
            onClick={() => setShowMovingHead(true)}
            className="mt-3 px-3 py-1 text-xs bg-[var(--panel-inset)] hover:bg-[var(--panel-raised)] border border-[var(--text-accent)] rounded text-[var(--text-accent)]"
          >
            DIY Moving Head
          </button>
        </div>
      </div>

      {showMovingHead && <HardwareMovingHeadLazy onClose={() => setShowMovingHead(false)} />}
    </div>
  );
}
