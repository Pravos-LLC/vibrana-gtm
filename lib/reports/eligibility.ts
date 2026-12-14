import type { ActionType } from "./guard";
import { addDays } from "../week";

// Calendar snapshots expose the presence of a provider link without sending its ID to the writer.
type Slot = {
  id: string; status: string; date: string; format: string; channels: string[];
  provider_linked?: boolean; zernio_post_id?: string | null;
};
type Proposal = {
  type: ActionType; item_id: string | null;
  change: { date?: string; format?: string; channels?: string[] };
};

export function calendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function proposedDates(actions: { type: string; status: string; change: {date?: string} }[]) {
  return [...new Set(actions.flatMap(a => a.status === "proposed" && (a.type === "new_story" || a.type === "move")
    && a.change.date && calendarDate(a.change.date) ? [a.change.date] : []))];
}

export function reviewedSlot(s?: Slot & {time: string | null; updated_at?: string; title: string; pillar: string}) {
  return s ? JSON.stringify([s.id, s.status, s.date, s.time, s.format, s.channels, s.title, s.pillar, s.updated_at]) : null;
}

/** One decision for the guard, the review screen (including old proposals) and the live write. */
export function blockedReason(a: Proposal, items: ReadonlyMap<string, Slot>, today: string): string | null {
  const { date, format, channels } = a.change;
  // The swap RPC takes only IDs. It cannot test the two date/time pairs that the owner reviewed.
  if (a.type === "swap" || a.type === "replace") return "Review both slots directly in the calendar.";
  if (a.type === "move" || a.type === "new_story") {
    if (!date || !calendarDate(date) || date <= today) return "The new date is not a future date.";
    if (a.type === "new_story") {
      if (channels?.length !== 1 || !["linkedin", "instagram", "youtube"].includes(channels[0]))
        return "Review one channel at a time in the calendar.";
      if (date > addDays(today, 14) || [0, 6].includes(new Date(date).getUTCDay()))
        return "Choose a weekday within the next two weeks.";
      for (const item of items.values()) {
        if (item.date === date && !["banked", "skipped"].includes(item.status)
          && item.channels.some(c => channels.includes(c))) return "This channel already has a slot on that date.";
      }
      return null;
    }
  }
  const slot = a.item_id && items.get(a.item_id);
  if (!slot) return "The original calendar item is missing.";
  const linked = slot.provider_linked || slot.zernio_post_id != null;
  if (linked || !["idea", "drafted", "approved"].includes(slot.status))
    return `This item is ${slot.status}${linked ? " and already in Zernio" : ""}. Choose an unscheduled draft instead.`;
  if (slot.date < today) return "The original slot has passed.";
  if (a.type === "change_format") {
    if (slot.status === "approved") return "Edit this approved item in the calendar to return it to draft.";
    if (!format || format === slot.format) return "Choose a different format.";
  }
  if (a.type === "move") {
    if (slot.date === date) return "Choose a different date.";
    for (const item of items.values()) {
      if (item.date === date && !["skipped", "banked"].includes(item.status)
        && item.channels.some(channel => slot.channels.includes(channel))) return "This channel already has a slot on that date.";
    }
  }
  return null;
}
