import { useRef } from 'react';

export interface CanvasGeneration {
  attributes: string | null;
  generation: number;
}

/**
 * `key` for the pattern canvas: bumps when the WebGL2 context on it needs other creation
 * attributes. They cannot be changed on a live context, and `restoreContext()` brings back the old
 * ones, so the only way is a new canvas. Backend swaps never bump it: the swap in place onto the
 * same canvas (#462) must not remount it.
 */
export function nextCanvasGeneration(
  prev: CanvasGeneration,
  active: boolean,
  attributes: WebGLContextAttributes,
): CanvasGeneration {
  if (!active) return prev;
  const next = JSON.stringify(attributes);
  if (next === prev.attributes) return prev;
  return { attributes: next, generation: prev.attributes === null ? prev.generation : prev.generation + 1 };
}

export function useWebGLCanvasGeneration(active: boolean, attributes: WebGLContextAttributes): number {
  // Resolved during render, so the new key and the effects that use the new canvas share a commit.
  const ref = useRef<CanvasGeneration>({ attributes: null, generation: 0 });
  ref.current = nextCanvasGeneration(ref.current, active, attributes);
  return ref.current.generation;
}
