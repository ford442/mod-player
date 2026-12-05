import { buildDiagnosticsBundle, serializeDiagnosticsBundle } from './faultReport';
import { downloadBlob } from './downloadBlob';

export interface CopyDiagnosticsResult {
  tone: 'ok' | 'error';
  text: string;
}

/**
 * "Copy diagnostics": the fault ring + current context as JSON, for a bug report (docs/FAULT_REPORTS.md).
 * Falls back to a file download when the clipboard is unavailable (no focus, permissions, an insecure
 * context). Shared by the debug panel and the error-boundary fallbacks, so a user whose page just
 * broke gets the same report without opening anything. Never throws: the result says what happened.
 */
export async function copyDiagnostics(): Promise<CopyDiagnosticsResult> {
  try {
    const bundle = await buildDiagnosticsBundle();
    const json = serializeDiagnosticsBundle(bundle);
    const count = `${bundle.faults.length} fault${bundle.faults.length === 1 ? '' : 's'}`;
    try {
      await navigator.clipboard.writeText(json);
      return { tone: 'ok', text: `Copied (${count})` };
    } catch {
      downloadBlob(
        new Blob([json], { type: 'application/json' }),
        `xasm1-diagnostics-${bundle.createdAt.replace(/[:.]/g, '-')}.json`,
      );
      return { tone: 'ok', text: `Clipboard unavailable — downloaded (${count})` };
    }
  } catch (e) {
    return { tone: 'error', text: `Failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}
