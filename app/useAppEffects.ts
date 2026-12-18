import { useEffect } from 'react';
import { startProjectMBridge } from '../utils/projectMBridge';
import { startAnalyserAnalysis } from '../utils/audioAnalysisBus';
import { usesOscilloscope } from '../utils/shaderVersion';
import { usePlayerEngine, usePlayerEngineInstance } from '../hooks/usePlayerEngine';
import { useDisplayShader } from '../hooks/usePlayerView';
import { usePlayerUiStore } from '../store/playerUiStore';

/**
 * Theme attribute on <html>. (There is no display-steps reset here any more: forcing 32
 * whenever a shader lacked the old 32/64 toggle clipped the v0.50+ rings to half a
 * pattern and overwrote the saved choice on every load — utils/displaySteps.ts.)
 */
export function useAppPresentationEffects(): void {
  const theme = usePlayerUiStore((s) => s.theme);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);
}

/** Consumers of the engine's audio taps: the ProjectM bridge, the analysis bus fallback, the scope buffer. */
export function useAppAudioTaps(): void {
  const engine = usePlayerEngineInstance();
  const analyserNode = usePlayerEngine((s) => s.analyserNode);
  const { displayShaderFile } = useDisplayShader();

  useEffect(() => startProjectMBridge(analyserNode), [analyserNode]);

  // Fallback producer for the analysis bus. Parks itself while the WebGPU
  // compute pass is publishing, so on a GPU-capable session this costs one idle
  // RAF tick and no analyser reads; in lite mode it is the only producer.
  useEffect(() => startAnalyserAnalysis(analyserNode), [analyserNode]);

  useEffect(() => {
    if (usesOscilloscope(displayShaderFile)) engine.requestOscBuffer();
  }, [engine, displayShaderFile]);
}
