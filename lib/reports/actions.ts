// Accepting or dismissing a weekly report's proposed calendar change (VIB-418). Accepting edits
// gtm_content_items only: a date, a format, or a new `idea` row. It never approves,
// schedules or publishes, and it refuses to touch anything already handed to Zernio, so John's approval
// gate and the scheduler stay exactly as they are.
import type { SupabaseClient } from "@supabase/supabase-js";
import { validateRow } from "../calendar-db";
import { blockedReason, calendarDate, reviewedSlot } from "./eligibility";
import { weekOfDate } from "../calendar";
import { must } from "../db";
import { readPages } from "../db-read";
import type { ActionType } from "./guard";
import { localDate } from "./week";

export type ActionRow = {
  id: string; report_id: string; position: number; type: ActionType; item_id: string | null; other_item_id: string | null;
  change: { date?: string; format?: string; title?: string; pillar?: string; channels?: string[]; signal_id?: string | null };
  proposal: string; rationale: string; evidence: { fact: string; value: number }[];
  status: "proposed" | "accepted" | "dismissed"; applied: unknown; decided_by: string | null; decided_at: string | null;
};
type Slot = { updated_at?: string; id: string; date: string; time: string | null; format: string; status: string; zernio_post_id: string | null; title: string; pillar: string; channels: string[] };

// Recheck the editable state in the write itself. A scheduler can claim a slot after the read.
async function editSlot(db: SupabaseClient, slot: Slot, patch: { date?: string; format?: string }) {
  const problems = validateRow({ id: slot.id, ...patch });
  if (problems.length) throw new Error(problems.join("; "));
  let query = db.from("gtm_content_items").update({
    ...patch, ...(patch.date ? { week: weekOfDate(patch.date) } : {}), updated_at: new Date().toISOString(),
  }).eq("id", slot.id).eq("status", slot.status).eq("date", slot.date).eq("format", slot.format)
    .is("zernio_post_id", null);
  if (slot.updated_at) query = query.eq("updated_at", slot.updated_at);
  query = slot.time == null ? query.is("time", null) : query.eq("time", slot.time);
  const updated = must(await query.select("id"), "edit calendar item");
  if (updated?.length !== 1) throw new Error("The slot changed during review. Refresh the calendar.");
}

/** Applies one accepted action. Returns the before and after of every row it touched. */
export async function applyAction(db: SupabaseClient, a: ActionRow, today = localDate(new Date()), expected?: string | null) {
  // Use the cockpit's existing database lease for both ways to occupy a day. This
  // serializes report decisions, not edits made outside the reports feature.
  const day = a.change.date;
  if ((a.type !== "new_story" && a.type !== "move") || !day || !calendarDate(day))
    return applyChecked(db, a, today, expected, Infinity);
  const lock = { p_job: `report.day.${day}`, p_holder: crypto.randomUUID() };
  const deadline = Date.now() + 60_000;
  const lease = await db.rpc("gtm_take_lease", { ...lock, p_seconds: 300 });
  if (lease.error || lease.data !== true) throw new Error("Could not reserve this day. Refresh the calendar.");
  try {
    return await applyChecked(db, a, today, expected, deadline);
  } finally {
    // A release outage must not turn a completed edit back into an open proposal. The lease expires.
    try { await db.rpc("gtm_release_lease", lock); } catch { /* expires automatically */ }
  }
}

async function applyChecked(db: SupabaseClient, a: ActionRow, today: string, expected: string | null | undefined, deadline: number) {
  const ids = [a.item_id, a.other_item_id].filter(Boolean) as string[];
  const rows = ids.length ? must(await db.from("gtm_content_items").select("id,date,time,format,status,zernio_post_id,title,pillar,channels,updated_at").in("id", ids), "items") as Slot[] : [];
  const day = a.change.date;
  if ((a.type === "move" || a.type === "new_story") && day && calendarDate(day)) {
    rows.push(...await readPages<Slot>((from,to) => db.from("gtm_content_items")
      .select("id,date,time,format,status,zernio_post_id,title,pillar,channels,updated_at", {count:"exact"})
      .or(`date.eq.${day},id.like.idea-report-${day}-*`).order("id").range(from,to), "check proposed day"));
  }
  if (Date.now() >= deadline) throw new Error("The calendar read timed out. Refresh the calendar.");
  const items = new Map(rows.map((slot) => [slot.id, slot]));
  const reason = blockedReason(a, items, today);
  if (reason) throw new Error(reason);
  if (a.type !== "new_story" && (!expected || reviewedSlot(items.get(a.item_id!)) !== expected))
    throw new Error("The slot changed during review. Refresh the calendar.");
  const get = (id: string | null) => items.get(id!)!;
  const date = a.change.date;
  switch (a.type) {
    case "move": {
      const s = get(a.item_id);
      await editSlot(db, s, { date: date! });
      return { before: [{ id: s.id, date: s.date }], after: [{ id: s.id, date }] };
    }
    case "swap":
    case "replace":
      throw new Error("Review both slots directly in the calendar.");
    case "change_format": {
      const s = get(a.item_id);
      await editSlot(db, s, { format: a.change.format! });
      return { before: [{ id: s.id, format: s.format }], after: [{ id: s.id, format: a.change.format }] };
    }
    case "new_story": {
      // Contenders with different titles pick the same first free primary key. Never retry
      // a collision here. The loser must recheck the day on a fresh review.
      const base = `idea-report-${date}-${a.change.channels![0]}-slot`;
      let id = base;
      for (let n = 2; items.has(id); n++) id = `${base}-${n}`;
      const row = {
        id, date: date!, week: weekOfDate(date!), time: null, pillar: a.change.pillar!, title: a.change.title!, format: a.change.format!,
        channels: a.change.channels ?? [], status: "idea", urls: {}, updated_at: new Date().toISOString(),
      };
      const result = await db.from("gtm_content_items").insert(row);
      if (result.error?.code === "23505") throw new Error("Another proposal claimed this date. Refresh the calendar.");
      must(result, "insert idea slot");
      return { before: [], after: [{ id, date: row.date, status: "idea", title: row.title, pillar: row.pillar, format: row.format, channels: row.channels }] };
    }
  }
}

/**
 * Accept or dismiss a proposed action. The decision is claimed first (a conditional update from `proposed`), so
 * two accepts that overlap (a double click, two tabs, a retried request) apply the change once: the second finds
 * nothing to claim. If applying fails, the claim is released back to `proposed` and the error is surfaced.
 */
export async function decideAction(db: SupabaseClient, id: string, decision: "accept" | "dismiss", actor: string, expected?: string | null) {
  const claimed = must(await db.from("gtm_report_actions")
    .update({ status: decision === "accept" ? "accepted" : "dismissed", decided_by: actor, decided_at: new Date().toISOString() })
    .eq("id", id).eq("status", "proposed").select("*"), "claim action") as ActionRow[];
  if (!claimed.length) {
    const cur = must(await db.from("gtm_report_actions").select("status").eq("id", id).maybeSingle(), "action") as { status: string } | null;
    throw new Error(cur ? `Already ${cur.status}.` : "No such change.");
  }
  const a = claimed[0];
  if (decision === "dismiss") return { id: a.id, status: a.status, decided_by: a.decided_by, decided_at: a.decided_at, applied: null };
  let applied: unknown;
  try {
    applied = await applyAction(db, a, undefined, expected);
  } catch (e) {
    const release = await db.from("gtm_report_actions").update({ status: "proposed", decided_by: null, decided_at: null }).eq("id", id).eq("status", "accepted");
    const note = release.error ? ` (and the change could not be reopened: ${release.error.message})` : "";
    throw new Error(`${(e as Error).message}${note}`);
  }
  must(await db.from("gtm_report_actions").update({ applied }).eq("id", id), "record applied change");
  return { id: a.id, status: a.status, decided_by: a.decided_by, decided_at: a.decided_at, applied };
}
