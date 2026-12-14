import type { ActionType } from "./guard";

// Calendar snapshots expose the presence of a provider link without sending its ID to the writer.
type Slot = { id: string; status: string; date: string; format: string; provider_linked?: boolean; zernio_post_id?: string | null };
type Proposal = { type: ActionType; item_id: string | null; other_item_id: string | null; change: { date?: string; format?: string } };

export function calendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** One decision for the guard, the review screen (including old proposals) and the live write. */
export function blockedReason(a: Proposal, items: ReadonlyMap<string, Slot>, today: string): string | null {
  const { date, format } = a.change;
  if ((a.type === "move" || a.type === "new_story") && (!date || !calendarDate(date) || date < today))
    return "The new date is not a future date.";
  if (a.type === "new_story") return null;
  const pair = a.type === "swap" || a.type === "replace";
  if (pair && a.item_id === a.other_item_id) return "Choose two different calendar items.";
  for (const id of pair ? [a.item_id, a.other_item_id] : [a.item_id]) {
    const slot = id && items.get(id);
    if (!slot) return "The original calendar item is missing.";
    const linked = slot.provider_linked || slot.zernio_post_id != null;
    if (linked || !["idea", "drafted", "approved"].includes(slot.status))
      return `This item is ${slot.status}${linked ? " and already in Zernio" : ""}. Choose an unscheduled draft instead.`;
    if (slot.date < today) return "The original slot has passed.";
    if (a.type === "change_format") {
      if (slot.status === "approved") return "Edit this approved item in the calendar to return it to draft.";
      if (!format || format === slot.format) return "Choose a different format.";
    }
    if (a.type === "move" && slot.date === date) return "Choose a different date.";
  }
  return null;
}
