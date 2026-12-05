/**
 * Validation + migration for FX rack state (#453). Built from FX_PARAM_SPECS so
 * the spec table stays the single source of ranges and defaults.
 *
 * `parseFxRackState` never throws: unknown / out-of-range / missing fields fall
 * back to defaults (numbers are clamped), and the module order is repaired to a
 * permutation of FX_MODULE_IDS. Persisted state, presets, MIDI-set values and
 * export snapshots all pass through it.
 */
import * as z from 'zod/mini';
import {
  DEFAULT_FX_ORDER,
  FX_MODULE_IDS,
  type FxModuleId,
  type FxRackState,
} from '../types';
import { FX_PARAM_SPECS, clampToSpec, defaultParams, type ParamSpec } from './paramSpecs';

export const FX_STATE_VERSION = 1;

// zod/mini (#564): the classic API pulled ~70 kB of schema/JSON-schema machinery into the first load.
function paramSchema(spec: ParamSpec): z.ZodMiniType<unknown> {
  switch (spec.kind) {
    case 'number':
      return z.pipe(
        z.catch(z.number(), spec.default),
        z.transform((v) => clampToSpec(spec, v)),
      );
    case 'bool':
      return z.catch(z.boolean(), spec.default);
    case 'enum': {
      const values = spec.options.map((o) => o.value);
      return z.pipe(
        z.catch(z.string(), spec.default),
        z.transform((v) => (values.includes(v) ? v : spec.default)),
      );
    }
  }
}

function moduleSchema(id: FxModuleId) {
  const shape: Record<string, z.ZodMiniType<unknown>> = {};
  for (const spec of FX_PARAM_SPECS[id]) shape[spec.key] = paramSchema(spec);
  return z.catch(
    z.object({
      enabled: z.catch(z.boolean(), false),
      params: z.catch(z.object(shape), () => defaultParams(id) as unknown as Record<string, unknown>),
    }),
    () => ({ enabled: false, params: defaultParams(id) as unknown as Record<string, unknown> }),
  );
}

function repairOrder(order: unknown): FxModuleId[] {
  const out: FxModuleId[] = [];
  if (Array.isArray(order)) {
    for (const id of order) {
      if ((FX_MODULE_IDS as readonly unknown[]).includes(id) && !out.includes(id as FxModuleId)) {
        out.push(id as FxModuleId);
      }
    }
  }
  for (const id of DEFAULT_FX_ORDER) if (!out.includes(id)) out.push(id);
  return out;
}

const modulesShape = Object.fromEntries(FX_MODULE_IDS.map((id) => [id, moduleSchema(id)])) as {
  [K in FxModuleId]: ReturnType<typeof moduleSchema>;
};

const FxRackStateSchema = z.object({
  version: z.catch(z.literal(FX_STATE_VERSION), FX_STATE_VERSION),
  enabled: z.catch(z.boolean(), true),
  order: z.pipe(z.optional(z.unknown()), z.transform(repairOrder)),
  modules: z.catch(
    z.object(modulesShape),
    () => z.object(modulesShape).parse({}) as z.infer<z.ZodMiniObject<typeof modulesShape>>,
  ),
});

/**
 * Upgrade older shapes to the current version. v1 is the first; this is the
 * hook later versions extend (e.g. `if (raw.version === 1) raw = v1to2(raw)`).
 */
function migrate(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return {};
  return raw;
}

/** Validate anything (persisted JSON, preset, snapshot) into a complete state. Never throws. */
export function parseFxRackState(raw: unknown): FxRackState {
  return FxRackStateSchema.parse(migrate(raw)) as unknown as FxRackState;
}

export function defaultFxRackState(): FxRackState {
  return parseFxRackState({});
}

/** Deep copy through the serialized form (what persistence / export see). */
export function cloneFxRackState(state: FxRackState): FxRackState {
  return parseFxRackState(JSON.parse(JSON.stringify(state)));
}

export function serializeFxRackState(state: FxRackState): string {
  return JSON.stringify(state);
}

/** Structural equality on the canonical (parsed) form. */
export function fxStatesEqual(a: FxRackState, b: FxRackState): boolean {
  return JSON.stringify(parseFxRackState(a)) === JSON.stringify(parseFxRackState(b));
}
