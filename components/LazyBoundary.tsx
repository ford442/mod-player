import { Suspense, type ReactNode } from 'react';
import { ErrorBoundary } from './ErrorBoundary';

export interface LazyBoundaryProps {
  /** Boundary id (see ErrorBoundary): `lazy:<name>`. */
  id: string;
  /** Human name of the lazily loaded part, for the failure wording. */
  label: string;
  /** Shown while the chunk loads. */
  fallback?: ReactNode;
  children: ReactNode;
}

/**
 * Suspense + ErrorBoundary for a `React.lazy` component (#564). A chunk that cannot be fetched — the
 * usual cause is a deploy that removed it from the server while the tab stayed open — rejects the
 * lazy import, which a bare Suspense turns into an uncaught render error that unmounts the app.
 * Here it becomes a recovery panel ("couldn't be loaded; reload to get the new version"), and the
 * rest of the player, audio included, keeps running.
 */
export function LazyBoundary({ id, label, fallback = null, children }: LazyBoundaryProps) {
  return (
    <ErrorBoundary id={id} kind="lazy" label={label}>
      <Suspense fallback={fallback}>{children}</Suspense>
    </ErrorBoundary>
  );
}
