import { useSyncExternalStore } from 'react';
import { getBuildUpdateState, subscribeBuildUpdate, type BuildUpdateState } from '../utils/buildUpdate';

/** The "a newer build is live" flag (utils/buildUpdate.ts) for the UpdateBanner. */
export function useBuildUpdate(): BuildUpdateState {
  return useSyncExternalStore(subscribeBuildUpdate, getBuildUpdateState, getBuildUpdateState);
}
