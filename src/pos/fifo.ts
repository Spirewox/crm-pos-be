import { quantityFromUnits, quantityUnits } from './saved-qty';

export type FifoBatch = { id: string; batchNumber: string; date: Date | string; createdAt?: Date | string; quantityRemaining: number; unitCost: number };
export type FifoAllocation = { batch_number: string; quantity: number; unit_cost: number; stock_log_id: string };

/** Receipt date, creation time, then ID. Expiry dates never change FIFO order. */
export function allocateFifo(rows: FifoBatch[], quantity: number, reserved: Record<string, number> = {}, uom?: string | null): FifoAllocation[] {
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('Quantity must be greater than zero');
  const time = (date: Date | string | undefined) => date ? new Date(date).getTime() || 0 : 0;
  const ordered = [...rows].sort((a, b) => time(a.date) - time(b.date) || time(a.createdAt) - time(b.createdAt) || a.id.localeCompare(b.id));
  const held = Object.fromEntries(Object.entries(reserved).map(([key, value]) => [key, Math.max(0, quantityUnits(value, uom))]));
  const result: FifoAllocation[] = [];
  let remaining = quantityUnits(quantity, uom);
  if (remaining <= 0) throw new Error('Quantity must be greater than zero at the supported precision');
  for (const batch of ordered) {
    const key = Buffer.from(batch.batchNumber).toString('hex');
    const balance = Math.max(0, quantityUnits(batch.quantityRemaining, uom));
    const unavailable = Math.min(held[key] || 0, balance);
    held[key] = (held[key] || 0) - unavailable;
    const take = Math.min(remaining, balance - unavailable);
    if (take > 0) result.push({ batch_number: batch.batchNumber, quantity: quantityFromUnits(take, uom), unit_cost: batch.unitCost, stock_log_id: batch.id });
    remaining -= take;
    if (remaining === 0) return result;
  }
  throw new Error('Insufficient available stock for this sale');
}

/**
 * Offline sales only (specs/pos-offline-phase-3-offline-cash-sales.md): like allocateFifo, but never
 * refuses. Each batch gives at most its balance; whatever is left over is the shortfall, which the
 * sale records and a manager reviews. Batch balances are never taken below zero.
 */
export function allocateFifoCapped(rows: FifoBatch[], quantity: number, uom?: string | null): { allocations: FifoAllocation[]; shortfall: number } {
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('Quantity must be greater than zero');
  const time = (date: Date | string | undefined) => date ? new Date(date).getTime() || 0 : 0;
  const ordered = [...rows].sort((a, b) => time(a.date) - time(b.date) || time(a.createdAt) - time(b.createdAt) || a.id.localeCompare(b.id));
  const allocations: FifoAllocation[] = [];
  let remaining = quantityUnits(quantity, uom);
  for (const batch of ordered) {
    const take = Math.min(remaining, Math.max(0, quantityUnits(batch.quantityRemaining, uom)));
    if (take > 0) allocations.push({ batch_number: batch.batchNumber, quantity: quantityFromUnits(take, uom), unit_cost: batch.unitCost, stock_log_id: batch.id });
    remaining -= take;
    if (remaining === 0) return { allocations, shortfall: 0 };
  }
  return { allocations, shortfall: quantityFromUnits(remaining, uom) };
}
