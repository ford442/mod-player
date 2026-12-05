import { useCallback, useState, type ReactNode } from 'react';
import { copyDiagnostics, type CopyDiagnosticsResult } from '../utils/copyDiagnostics';
import { boundaryCopy } from '../utils/boundaryCopy';
import type { BoundaryKind } from '../utils/renderFaultInjection';

export interface BoundaryFallbackProps {
  /** The boundary's id (also the injection key); exposed as `data-boundary` for tests and bug reports. */
  id: string;
  kind: BoundaryKind;
  /** Human name of the region that failed, e.g. "Visualizer". */
  label: string;
  error: Error;
  /** Clear the error and render the subtree again. */
  reset: () => void;
  /** Extra content between the message and the actions (the minimal transport). */
  children?: ReactNode;
}

const BTN =
  'min-h-[44px] min-w-[44px] rounded border px-3 py-2 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 disabled:opacity-50';
const PRIMARY = `${BTN} border-cyan-400 bg-cyan-700 text-white hover:bg-cyan-600`;
const SECONDARY = `${BTN} border-gray-500 bg-gray-800 text-gray-100 hover:bg-gray-700`;

/** The recovery UI every boundary shows: message, "Try again", "Reload page", "Copy diagnostics". */
export function BoundaryFallback({ id, kind, label, error, reset, children }: BoundaryFallbackProps) {
  const copy = boundaryCopy(kind, label, error);
  const [status, setStatus] = useState<CopyDiagnosticsResult | null>(null);
  const [busy, setBusy] = useState(false);

  const onCopy = useCallback(async () => {
    setBusy(true);
    setStatus(await copyDiagnostics());
    setBusy(false);
  }, []);
  const onReload = useCallback(() => window.location.reload(), []);

  const tryAgain = copy.canRetry ? (
    <button key="retry" type="button" className={copy.reloadFirst ? SECONDARY : PRIMARY} onClick={reset}>
      Try again
    </button>
  ) : null;
  const reload = (
    <button key="reload" type="button" className={copy.reloadFirst ? PRIMARY : SECONDARY} onClick={onReload}>
      Reload page
    </button>
  );

  return (
    <div
      role="alert"
      data-boundary={id}
      data-boundary-kind={kind}
      className="my-2 w-full rounded-lg border border-red-500/50 bg-red-950/60 p-4 text-left text-red-50"
    >
      <p className="text-base font-semibold">{copy.title}</p>
      <p className="mt-1 text-sm text-red-100/90">{copy.body}</p>
      {children}
      <div className="mt-3 flex flex-wrap gap-2">
        {copy.reloadFirst ? [reload, tryAgain] : [tryAgain, reload]}
        <button type="button" className={SECONDARY} disabled={busy} onClick={() => void onCopy()}>
          Copy diagnostics
        </button>
      </div>
      {status && (
        <p role="status" className={`mt-2 text-xs ${status.tone === 'ok' ? 'text-green-200' : 'text-red-200'}`}>
          {status.text}
        </p>
      )}
    </div>
  );
}
