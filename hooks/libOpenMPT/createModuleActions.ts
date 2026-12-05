import type { PatternMatrix } from '../../types';
import type { OpenModuleParse } from '../../utils/parseModuleWithLib';
import { createModuleFromBytes } from '../../utils/wasmHeap';
import { parserLog } from '../../utils/parserDebug';
import { createParserWorkerClient, PARSER_SLOW_HINT_MS } from '../../utils/parserWorker';
import { rowsPerSecondFromBpm } from '../../utils/playheadPrediction';
import {
  createPlayheadLagTracker,
  createPositionReportTracker,
} from '../../utils/playheadLagMonitor';
import {
  emptyInstrumentTable,
  isLibReadyForParse,
  resolveParsedModule,
} from './parseModule';
import type { LibOpenMPTRefs, LibOpenMPTSetters, TransportPort } from './types';
import { publishSongBytes } from '../../utils/songIdentity';
import { createLogger } from '../../utils/log';
import { describeLoadError } from '../../utils/moduleLoadError';

const log = createLogger('Module');

export interface ModuleActionsDeps {
  refs: LibOpenMPTRefs;
  setters: LibOpenMPTSetters;
  stopMusic: (destroy?: boolean) => void;
  transport: TransportPort;
  /**
   * The module is installed (just before the `parsed` transition) — the engine starts the song map's
   * structure read (#537) from these bytes. Not called for a superseded or failed parse.
   */
  onParsed?: (fileData: Uint8Array, fileName: string) => void;
}

export interface ProcessModuleOptions {
  /** Keep the transport paused across the load: the new module is cued at order 0 row 0, not played. */
  keepPaused?: boolean;
}

export function createEnsureMainThreadModule(refs: LibOpenMPTRefs) {
  return async (data: Uint8Array) => {
    const lib = refs.libopenmptRef.current;
    if (!lib) {
      console.error('[ensureMainThreadModule] libopenmpt not initialized');
      return;
    }
    if (refs.currentModulePtr.current !== 0) return;

    let modPtr: number;
    try {
      modPtr = createModuleFromBytes(lib, data);
    } catch (err) {
      console.error('[ensureMainThreadModule] Failed to create main-thread module:', err);
      return;
    }

    if (modPtr !== 0) {
      refs.currentModulePtr.current = modPtr;
      log.log('ensureMainThreadModule: Main-thread module created for fallback');
    } else {
      console.error('[ensureMainThreadModule] Failed to create main-thread module');
    }
  };
}

export function createProcessModuleData(deps: ModuleActionsDeps) {
  const { refs, setters, stopMusic, transport, onParsed } = deps;
  const {
    libopenmptRef,
    currentModulePtr,
    fileDataRef,
    workerRef,
    parserWorkerHealthyRef,
    patternBackfillAbortRef,
    patternMatricesRef,
    workletBpmRef,
    workletRowsPerSecRef,
    audioClockStartRef,
    workletTimeAtStartRef,
    driftAccumulatorRef,
    lastCorrectedTimeRef,
    lastWorkletUpdateRef,
    workletPositionSampleRef,
    pendingSeekRef,
    lastUiOrderRef,
    lastUiRowIntRef,
    lastUiBpmRef,
    lastSyncDebugUiMsRef,
    seekAcknowledgedRef,
    playbackStateRef,
    channelStatesRef,
    workletModuleTokenRef,
    playheadLagTrackerRef,
    positionReportTrackerRef,
    lastPositionSampleTimeRef,
  } = refs;

  const {
    setStatus,
    setIsModuleLoaded,
    setPlaybackRowFraction,
    setModuleInfo,
    setInstrumentNames,
    setSampleNames,
    setModuleFormat,
    setInstrumentTable,
    setModuleComments,
    setModuleDurationSeconds,
    setModuleFileName,
    setTotalPatternRows,
    setSequencerMatrix,
    setSequencerCurrentRow,
    setSequencerGlobalRow,
    setChannelStates,
  } = setters;

  return async (fileData: Uint8Array, fileName: string, options?: ProcessModuleOptions) => {
    const lib = libopenmptRef.current;
    if (!lib) {
      console.error('[processModuleData] libopenmpt not initialized');
      setStatus('Error: Audio library not initialized');
      return;
    }

    log.log('processModuleData: Processing module:', fileName, 'size:', fileData.byteLength);

    workletModuleTokenRef.current += 1;
    // Also this load's identity: a second load started while this one parses supersedes it.
    const loadToken = workletModuleTokenRef.current;
    const superseded = () => loadToken !== workletModuleTokenRef.current;
    playheadLagTrackerRef.current = createPlayheadLagTracker();
    positionReportTrackerRef.current = createPositionReportTracker();
    lastPositionSampleTimeRef.current = -1;
    stopMusic(false);
    // A module loaded while paused is cued rather than played: `holdPaused` keeps the transport
    // reading as paused through the load (the UI never flashes "stopped"), and it lands paused.
    transport.send('load', undefined, { holdPaused: Boolean(options?.keepPaused) });
    if (options?.keepPaused) {
      // stopMusic reset the pause clock; the cued module is paused at its start from here on.
      const audioCtx = refs.audioContextRef.current;
      refs.pauseClockRef.current = { pausedAt: audioCtx ? audioCtx.currentTime : 0, resumedAt: null };
    }

    setIsModuleLoaded(false);
    setPlaybackRowFraction(0);

    if (currentModulePtr.current !== 0) {
      log.log('processModuleData: Destroying previous main-thread module');
      lib._openmpt_module_destroy(currentModulePtr.current);
      currentModulePtr.current = 0;
    }

    const fileDataCopy = fileData.slice();
    fileDataRef.current = fileDataCopy;
    // Per-song FX presets (#453) key on a hash of the whole file. Every load
    // path (drop, playlist, default module) comes through here.
    void publishSongBytes(fileDataCopy);

    const useWorkerParse = !isLibReadyForParse(lib);
    if (useWorkerParse && !workerRef.current && parserWorkerHealthyRef.current) {
      // One warm worker for the session: it keeps its libopenmpt between parses. The client
      // replaces a worker that crashes or hangs; a broken worker *script* turns workers off.
      workerRef.current = createParserWorkerClient({
        onFatalError: (message) => {
          parserWorkerHealthyRef.current = false;
          console.error('[Parser] worker unhealthy:', message);
        },
      });
    }

    setStatus(`Parsing "${fileName}"…`);
    parserLog('processModuleData start', fileName);

    const slowHintTimer = window.setTimeout(() => {
      setStatus(`Parsing "${fileName}"… (still loading)`);
    }, PARSER_SLOW_HINT_MS);

    const onParseProgress = (stage: 'fetch' | 'wasm' | 'patterns' | 'instruments') => {
      if (stage === 'fetch') {
        setStatus(`Parsing "${fileName}"… (fetching parser engine)`);
      } else if (stage === 'patterns') {
        setStatus(`Parsing "${fileName}"… (reading patterns)`);
      }
    };

    let patternMatrices: PatternMatrix[];
    let metadata: import('../../types').WorkerParseResponse['metadata'];
    let loadedInstrumentTable = emptyInstrumentTable();
    // The main-thread parse's module handle, kept open for the backfill. Owned here until handed to
    // the backfill: every return before that point must dispose it.
    let openModule: OpenModuleParse | null = null;

    try {
      const parsed = await resolveParsedModule(
        lib,
        useWorkerParse && parserWorkerHealthyRef.current ? workerRef.current : null,
        fileDataCopy,
        fileName,
        onParseProgress,
      );
      patternMatrices = parsed.patternMatrices;
      metadata = parsed.metadata;
      loadedInstrumentTable = parsed.instrumentTable ?? emptyInstrumentTable();
      openModule = parsed.openModule ?? null;
    } catch (err) {
      if (superseded()) return;
      console.error(`[processModuleData] Parse failed (${fileName}):`, err);
      setStatus(`Error: ${describeLoadError(err, fileName, fileDataCopy.byteLength)}`);
      transport.send('loadFailed');
      return;
    } finally {
      window.clearTimeout(slowHintTimer);
    }

    if (superseded()) {
      openModule?.dispose();
      log.log(`processModuleData: "${fileName}" superseded by a newer load — dropping its result`);
      return;
    }
    if (!patternMatrices.length || !metadata.numOrders) {
      openModule?.dispose();
      setStatus('Error: No pattern data in module');
      console.error('[Parser] empty patternMatrices after parse');
      transport.send('loadFailed');
      return;
    }

    patternBackfillAbortRef.current?.abort();
    const matrices: (PatternMatrix | null)[] = new Array(metadata.numOrders).fill(null);
    matrices[0] = patternMatrices[0] ?? null;
    for (let i = 1; i < patternMatrices.length; i++) {
      matrices[i] = patternMatrices[i] ?? null;
    }
    patternMatricesRef.current = matrices;

    const patternsComplete = patternMatrices.length >= metadata.numOrders;
    if (!patternsComplete && openModule) {
      const backfillAbort = new AbortController();
      patternBackfillAbortRef.current = backfillAbort;
      const backfillFileName = fileName;
      // Same handle as the order-0 parse (no second create); the backfill destroys it when done.
      const parse = openModule;
      openModule = null;
      void parse.backfill(matrices, { startOrder: patternMatrices.length, signal: backfillAbort.signal })
        .then(() => {
          if (backfillAbort.signal.aborted) return;
          log.log(
            `[Parser] pattern backfill complete (${backfillFileName}):`,
            metadata.numOrders,
            'orders',
          );
        })
        .catch((err) => {
          if (!backfillAbort.signal.aborted) {
            console.warn(`[Parser] pattern backfill failed (${backfillFileName}):`, err);
          }
        });
    }
    // Nothing left to backfill (or no handle to do it with): release the parse's module now.
    openModule?.dispose();
    openModule = null;

    workletBpmRef.current = metadata.initialBpm || 125;

    setModuleInfo({
      title: metadata.title || fileName,
      order: 0,
      row: 0,
      bpm: metadata.initialBpm,
      numChannels: metadata.numChannels,
    });
    setInstrumentNames(metadata.instruments ?? []);
    setSampleNames(metadata.samples ?? []);
    setModuleFormat(metadata.format ?? '');
    setInstrumentTable(loadedInstrumentTable);
    setModuleComments(metadata.comments ?? '');
    setModuleDurationSeconds(metadata.durationSeconds);
    setModuleFileName(fileName);
    setTotalPatternRows(metadata.totalPatternRows);

    setSequencerMatrix(patternMatrices[0] ?? null);
    setSequencerCurrentRow(0);
    setSequencerGlobalRow(0);
    setChannelStates(
      new Array(metadata.numChannels).fill({
        volume: 0, pan: 128, freq: 0, trigger: 0, noteAge: 0,
        activeEffect: 0, effectValue: 0, isMuted: 0,
      }),
    );
    channelStatesRef.current = new Array(metadata.numChannels)
      .fill(null)
      .map(() => ({
        volume: 0, pan: 128, freq: 0, trigger: 0, noteAge: 0,
        activeEffect: 0, effectValue: 0, isMuted: 0,
      }));

    audioClockStartRef.current = 0;
    workletTimeAtStartRef.current = 0;
    driftAccumulatorRef.current = 0;
    lastCorrectedTimeRef.current = 0;
    lastWorkletUpdateRef.current = 0;
    workletPositionSampleRef.current = null;
    workletRowsPerSecRef.current = rowsPerSecondFromBpm(125);
    pendingSeekRef.current = null;
    lastUiOrderRef.current = -1;
    lastUiRowIntRef.current = -1;
    lastUiBpmRef.current = -1;
    lastSyncDebugUiMsRef.current = 0;
    seekAcknowledgedRef.current = true;

    playbackStateRef.current = {
      playheadRow: 0,
      currentOrder: 0,
      timeSec: 0,
      beatPhase: 0,
      kickTrigger: 0,
      grooveAmount: 0.5,
      lastUpdateTimestamp: 0,
    };

    setIsModuleLoaded(true);
    setStatus(`Loaded "${metadata.title || fileName}"`);
    onParsed?.(fileDataCopy, fileName);
    // A cued module lands paused at its start; one the user stopped mid-parse stays stopped.
    transport.send(
      'parsed',
      transport.phase === 'stopped' ? 'stopped' : options?.keepPaused ? 'paused' : 'ready',
    );
  };
}

export function createLoadModule(
  refs: LibOpenMPTRefs,
  setStatus: (status: string) => void,
  processModuleData: (fileData: Uint8Array, fileName: string, options?: ProcessModuleOptions) => Promise<void>,
) {
  return async (fileData: Uint8Array, fileName: string) => {
    if (!refs.libopenmptRef.current) return;
    refs.userModuleLoadedRef.current = true;
    setStatus(`Loading "${fileName}"...`);
    // Loading a module while paused cues it (loads from the start, stays paused) instead of starting
    // it — useful to line up the next track and release it with play / MIDI. Loading while playing or
    // stopped still starts it. forceModuleLoad makes play() do a real (re)load instead of resuming.
    const wasPaused = refs.isPausedRef.current;
    await processModuleData(fileData, fileName, wasPaused ? { keepPaused: true } : undefined);
    if (refs.playRef.current) await refs.playRef.current({ forceModuleLoad: true });
  };
}
