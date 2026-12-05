/** Lazy song map (#537): its chunk loads when the map first renders. */
import { lazy } from 'react';
import { LazyBoundary } from './LazyBoundary';

const SongMap = lazy(() => import('./SongMap').then((m) => ({ default: m.SongMap })));

export function SongMapLazy() {
  return (
    <LazyBoundary id="lazy:song-map" label="Song map" fallback={<div className="h-6 rounded bg-panel-inset" aria-hidden="true" />}>
      <SongMap />
    </LazyBoundary>
  );
}
