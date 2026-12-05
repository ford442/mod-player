import { useSyncExternalStore } from 'react';
import { getInjectedRenderFault, subscribeRenderFault } from '../utils/renderFaultInjection';

/**
 * Throws on render while a render fault is injected for `id` (utils/renderFaultInjection.ts). Every
 * ErrorBoundary renders one as its first child, so a test can prove each boundary's recovery UI with
 * a real render error instead of trusting the wiring. Renders nothing otherwise.
 */
export function RenderFaultProbe({ id }: { id: string }) {
  const injected = useSyncExternalStore(subscribeRenderFault, getInjectedRenderFault, () => null);
  if (injected === id) throw new Error(`Injected render fault (${id})`);
  return null;
}
