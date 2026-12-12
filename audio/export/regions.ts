/**
 * Loop / order-row regions of a song (#551, phase 2): pure helpers on the probe's `orders` and
 * `songLoop`, shared by the planner (estimates, validation) and the panel (the picker). The
 * *exact* start / end come from libopenmpt in the worker (`set_position_order_row`); everything
 * here is the estimate shown before a render and the sanity check on what the user picked.
 */
import type { ExportModuleInfo, ExportRegion, OrderRow } from './types';

export function formatOrderRow(position: OrderRow): string {
  const hex = (n: number, width: number) => n.toString(16).toUpperCase().padStart(width, '0');
  return `order ${hex(position.order, 2)} row ${hex(position.row, 2)}`;
}

/** A human description of a region for the README and the panel. */
export function describeRegion(region: ExportRegion): string {
  const what = region.kind === 'song-loop' ? 'song loop' : region.kind === 'loop-region' ? 'loop region (A–B)' : 'order/row range';
  const end = region.end ? formatOrderRow(region.end) : 'end of song';
  return `${what}: ${formatOrderRow(region.start)} to ${end}`;
}

/** Why `region` cannot be exported from this module, or null. Only checks what the probe knows. */
export function validateRegion(module: ExportModuleInfo, region: ExportRegion): string | null {
  const orders = module.orders;
  const check = (p: OrderRow, label: string): string | null => {
    if (!Number.isInteger(p.order) || !Number.isInteger(p.row) || p.order < 0 || p.row < 0) {
      return `The ${label} position is not a valid order/row`;
    }
    if (!orders) return null;
    const info = orders[p.order];
    if (!info) return `The ${label} order ${p.order} is not in this song (${orders.length} orders)`;
    if (p.row >= info.rows) return `The ${label} row ${p.row} is past the end of order ${p.order} (${info.rows} rows)`;
    return null;
  };
  if (region.kind === 'song-loop' && module.songLoop === null) return "This song's loop point could not be read";
  return check(region.start, 'start') ?? (region.end ? check(region.end, 'end') : null);
}

/** Seconds at the start of `order` (first visit), or an even share of the song when playback never reaches it. */
function orderStartSeconds(module: ExportModuleInfo, order: number): number {
  const orders = module.orders;
  const known = orders?.[order]?.startSeconds;
  if (known !== undefined && known !== null) return known;
  const count = orders?.length ?? 0;
  return count > 0 ? (order / count) * module.durationSeconds : 0;
}

/** Seconds where `order` ends: the next later-starting order's start, else the end of the song. */
function orderEndSeconds(module: ExportModuleInfo, order: number): number {
  const start = orderStartSeconds(module, order);
  const orders = module.orders ?? [];
  let end = module.durationSeconds;
  for (let o = 0; o < orders.length; o++) {
    const s = orders[o]?.startSeconds;
    if (s !== undefined && s !== null && s > start && s < end) end = s;
  }
  return end;
}

/**
 * Estimated seconds of a position: its order's start plus the row's share of the order. Exact at
 * row 0; elsewhere it follows the average row length of the order, so tempo changes inside an
 * order move the true value (the render uses libopenmpt's, not this).
 */
export function approximatePositionSeconds(module: ExportModuleInfo, position: OrderRow): number {
  const start = orderStartSeconds(module, position.order);
  const rows = module.orders?.[position.order]?.rows ?? 0;
  if (rows <= 0 || position.row <= 0) return start;
  const end = orderEndSeconds(module, position.order);
  return start + (Math.min(position.row, rows) / rows) * Math.max(0, end - start);
}

export function approximateRegionSeconds(
  module: ExportModuleInfo,
  region: ExportRegion,
): { startSeconds: number; endSeconds: number } {
  const startSeconds =
    region.kind === 'song-loop' && module.songLoop
      ? module.songLoop.startSeconds
      : approximatePositionSeconds(module, region.start);
  const endSeconds = region.end ? approximatePositionSeconds(module, region.end) : module.durationSeconds;
  return { startSeconds, endSeconds };
}
