import { Component, type ErrorInfo, type ReactNode } from 'react';
import { resetKeysChanged } from '../utils/boundaryCopy';
import { checkForNewBuild, isChunkLoadError } from '../utils/buildUpdate';
import { recordFault } from '../utils/faultReport';
import type { BoundaryKind } from '../utils/renderFaultInjection';
import { BoundaryFallback } from './BoundaryFallback';
import { RenderFaultProbe } from './RenderFaultProbe';

export interface ErrorBoundaryProps {
  /** Unique name: the injection key, `data-boundary`, and the fault `source` (`boundary:<id>`). */
  id: string;
  kind: BoundaryKind;
  /** Human name of the region, used in the fallback's wording. */
  label: string;
  /** Replaces the default fallback; it must still call `reset` from a button. */
  fallback?: (props: { error: Error; reset: () => void }) => ReactNode;
  /** When any entry changes, a shown error is cleared and the subtree is tried again. */
  resetKeys?: readonly unknown[];
  children?: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Catches render errors in its subtree and shows a recovery UI instead of unmounting the app (#564).
 *
 * Error boundaries have no hook form, so this is the one class component in the app. The player
 * engine lives above every boundary except `root` (hooks/useLibOpenMPT.ts is mounted by App), so a
 * crash in the visualizer or a side panel leaves audio and the transport running; `root` can only
 * offer a reload. Every caught error is recorded as a `react-error` fault, so "Copy diagnostics"
 * includes it.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: Error, _info: ErrorInfo): void {
    recordFault({ kind: 'react-error', source: `boundary:${this.props.id}`, error });
    // A chunk that will not load is the usual symptom of a redeploy: ask the server whether a newer
    // build is live, so the update banner appears even if no other trigger has fired yet.
    if (isChunkLoadError(error)) void checkForNewBuild({ force: true });
  }

  override componentDidUpdate(prev: ErrorBoundaryProps): void {
    if (this.state.error && resetKeysChanged(prev.resetKeys, this.props.resetKeys)) this.reset();
  }

  reset = (): void => {
    this.setState({ error: null });
  };

  override render(): ReactNode {
    const { error } = this.state;
    const { id, kind, label, fallback, children } = this.props;
    if (error) {
      return fallback ? (
        fallback({ error, reset: this.reset })
      ) : (
        <BoundaryFallback id={id} kind={kind} label={label} error={error} reset={this.reset} />
      );
    }
    return (
      <>
        <RenderFaultProbe id={id} />
        {children}
      </>
    );
  }
}
