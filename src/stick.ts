// Data from the stick gateway (gateway/ in this repo): the inverter's own
// 5-minute records, pushed to POST /api/ingest by a daemon on the LAN. The
// primary source while fresh; WAAREE's cloud is the backup. The stick has no energy meter, so
// only solar figures are filled in.
//
// KV keys:
//   stick_link        - the gateway's WAAREE link {mode, since, seen}; written
//                       when the mode changes, and otherwise at most once
//                       every LINK_SEEN_REFRESH_S to keep `seen` current
//   stick:YYYY-MM-DD  - that plant-local day's records, sorted by time. One
//                       write per ingest per day touched; ingest never
//                       writes `state` (poll.ts folds this in on its own
//                       write, which keeps the daily KV budget).

import type { Env } from "./env";
import * as mapping from "./mapping";
import * as sun from "./sun";
import { makeCurvePoint, type CurvePoint, type Month, type MonthDay, type State, type WaareeLink } from "./model";

export interface StickRecord {
  t: number; // real unix seconds (the gateway maps the stick's clock)
  ac_w: number;
  grid_v: number;
  hz: number;
  pv_v: number;
  pv_a: number;
  temp_a: number; // unverified against the inverter display
  life_wh: number; // lifetime generation counter, 100 Wh steps
  state: number; // 2 = generating; other codes unverified
}

const DEDUPE_S = 60;
const KEEP_TTL = 400 * 86400;
// Fresh enough to call "now": the gateway pushes every 5 min and the stick
// samples every 5 min, so allow a missed round.
export const STICK_FRESH_S = 16 * 60;
// Longest gap in samples still integrated as continuous output.
const MAX_GAP_S = 15 * 60;

export function stickEnabled(env: Env): boolean {
  return Boolean(env.INGEST_TOKEN);
}

export function tzMin(env: Env): number {
  const n = Number(env.TZ_OFFSET_MIN);
  return Number.isFinite(n) && n !== 0 ? n : 330;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Plant-local civil date "YYYY-MM-DD" of a real unix time. */
export function localDate(unix: number, tz: number): string {
  const [y, m, d] = mapping.civilFromDays(Math.floor((unix + tz * 60) / 86400));
  return `${String(y).padStart(4, "0")}-${pad(m)}-${pad(d)}`;
}

export function localHHMM(unix: number, tz: number): string {
  const s = (((unix + tz * 60) % 86400) + 86400) % 86400;
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}`;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Validates one pushed record; null if it is not usable. */
export function parseRecord(x: unknown, nowSec: number): StickRecord | null {
  if (!x || typeof x !== "object") return null;
  const o = x as Record<string, unknown>;
  const t = num(o.t);
  const ac_w = num(o.ac_w);
  if (t === null || ac_w === null) return null;
  // Not before 2020, not more than a day ahead; power within the physically possible.
  if (t < 1577836800 || t > nowSec + 86400 || ac_w < 0 || ac_w > 100000) return null;
  return {
    t: Math.round(t),
    ac_w: Math.round(ac_w),
    grid_v: num(o.grid_v) ?? 0,
    hz: num(o.hz) ?? 0,
    pv_v: num(o.pv_v) ?? 0,
    pv_a: num(o.pv_a) ?? 0,
    temp_a: num(o.temp_a) ?? 0,
    life_wh: num(o.life_wh) ?? 0,
    state: num(o.state) ?? 0,
  };
}

/** Merges `incoming` into `existing` (both sorted by t); a record within
 * DEDUPE_S of one already held is the same sample and the held one wins. */
export function mergeRecords(existing: StickRecord[], incoming: StickRecord[]): StickRecord[] {
  const out = [...existing];
  for (const r of [...incoming].sort((a, b) => a.t - b.t)) {
    let i = out.length;
    while (i > 0 && out[i - 1]!.t > r.t) i--;
    const before = out[i - 1];
    const after = out[i];
    if ((before && r.t - before.t <= DEDUPE_S) || (after && after.t - r.t <= DEDUPE_S)) continue;
    out.splice(i, 0, r);
  }
  return out;
}

export function groupByDay(recs: StickRecord[], tz: number): Map<string, StickRecord[]> {
  const m = new Map<string, StickRecord[]>();
  for (const r of recs) {
    const k = localDate(r.t, tz);
    const list = m.get(k);
    if (list) list.push(r);
    else m.set(k, [r]);
  }
  return m;
}

export function dayCurve(recs: StickRecord[], tz: number): CurvePoint[] {
  return recs.map((r) => makeCurvePoint(localHHMM(r.t, tz), r.ac_w, false, 0, 0, 0));
}

/** The day's generation. The stick's lifetime counter (the inverter's own
 * AC-side meter) differences to the day's energy to within 0.1 kWh; the
 * trapezoid over the samples backs it up when the counter is missing or
 * the day's first samples were lost. */
export function dayProducedWh(recs: StickRecord[]): number {
  const energy = dayEnergy(recs);
  return energy.counterWh ?? energy.sampledWh;
}

function dayEnergy(recs: StickRecord[]): { sampledWh: number; counterWh: number | null } {
  if (recs.length === 0) return { sampledWh: 0, counterWh: null };
  let integ = 0;
  for (let i = 1; i < recs.length; i++) {
    const dt = recs[i]!.t - recs[i - 1]!.t;
    if (dt > 0 && dt <= MAX_GAP_S) integ += ((recs[i]!.ac_w + recs[i - 1]!.ac_w) / 2) * (dt / 3600);
  }
  const first = recs[0]!.life_wh;
  const last = recs[recs.length - 1]!.life_wh;
  const counter = first > 0 && last >= first ? last - first : 0;
  // They agree within a few percent on a good day. Reject counters that are
  // far below the integral (reset / lost first samples) or far above it
  // (stale/backlog record mapped into this day after a clock change).
  const counterMax = Math.max(integ * 2, integ + 2000);
  const counterWh = counter > 0 && counter >= integ * 0.5 && counter <= counterMax ? counter : null;
  return { sampledWh: integ, counterWh };
}

/** Counter energy before the first sample, when the prior day ended at zero
 * after sunset. Its timing is unknown: callers must label it as estimated. */
export function missingMorningWh(env: Env, today: StickRecord[], previous: StickRecord[], tz: number): number {
  const first = today[0], last = previous[previous.length - 1];
  const capacity = Number(env.INVERTER_KW) * 1000;
  if (!first || !last || !Number.isFinite(capacity) || capacity <= 0 || last.ac_w !== 0 || last.life_wh <= 0) return 0;
  if (localDate(first.t - 86400, tz) !== localDate(last.t, tz)) return 0;
  const [yy, mm, dd] = mapping.civilFromDays(Math.floor((last.t + tz * 60) / 86400));
  const lat = Number(env.LAT) || sun.DEFAULT_LAT, lon = Number(env.LON) || sun.DEFAULT_LON;
  const prevSun = sun.sunTimes(lat, lon, yy, mm, dd);
  const [y, m, d] = mapping.civilFromDays(Math.floor((first.t + tz * 60) / 86400));
  const sunrise = sun.sunTimes(lat, lon, y, m, d).sunrise;
  const minutes = (v: string) => Number(v.slice(0, 2)) * 60 + Number(v.slice(3, 5));
  const elapsed = minutes(localHHMM(first.t, tz)) - minutes(sunrise);
  const missing = first.life_wh - last.life_wh;
  if (localHHMM(last.t, tz) < prevSun.sunset || elapsed < 180 || missing <= 0 || missing > capacity * elapsed / 60) return 0;
  // Reject counter resets and jumps inconsistent with inverter capacity.
  for (let i = 1; i < today.length; i++) {
    const a = today[i - 1]!, b = today[i]!;
    if (b.t <= a.t || b.life_wh < a.life_wh || b.life_wh - a.life_wh > capacity * (b.t - a.t) / 3600 + 200) return 0;
  }
  return missing;
}

/** A finished day can replace a cloud daily total only with adequate coverage. */
export function completeLocalDay(env: Env, records: StickRecord[], previous: StickRecord[], tz: number): boolean {
  if (records.length < 3) return false;
  const first = records[0]!, last = records[records.length - 1]!;
  const [y, m, d] = mapping.civilFromDays(Math.floor((first.t + tz * 60) / 86400));
  const times = sun.sunTimes(Number(env.LAT) || sun.DEFAULT_LAT, Number(env.LON) || sun.DEFAULT_LON, y, m, d);
  const minutes = (v: string) => Number(v.slice(0, 2)) * 60 + Number(v.slice(3, 5));
  if (minutes(localHHMM(last.t, tz)) < minutes(times.sunset) - 30) return false;
  if (minutes(localHHMM(first.t, tz)) > minutes(times.sunrise) + 60 && !missingMorningWh(env, records, previous, tz)) return false;
  return records.every((r, i) => !i || (r.t > records[i - 1]!.t && r.t - records[i - 1]!.t <= MAX_GAP_S));
}

interface LocalDayYield {
  wh: number;
  minimumWh: number;
  estimatedMorningWh: number;
  complete: boolean;
}

export function localDayYield(env: Env, records: StickRecord[], previous: StickRecord[], tz: number): LocalDayYield {
  const energy = dayEnergy(records);
  const estimatedMorningWh = missingMorningWh(env, records, previous, tz);
  const counterWh = energy.counterWh !== null && records.every((r, i) => !i || r.life_wh >= records[i - 1]!.life_wh)
    ? energy.counterWh : 0;
  return {
    wh: (energy.counterWh ?? energy.sampledWh) + estimatedMorningWh,
    minimumWh: counterWh + estimatedMorningWh,
    estimatedMorningWh,
    complete: completeLocalDay(env, records, previous, tz),
  };
}

/** Partial telemetry can fill a missing total or disprove a smaller cloud reading. */
export function reconcileDayWh(cloudWh: number | null, local: LocalDayYield | undefined): number | null {
  if (local?.complete || (local && local.wh > 0 && !cloudWh)) return local.wh;
  // Ignore differences smaller than half the inverter counter's 100 Wh step.
  if (local && cloudWh !== null && local.minimumWh > cloudWh + 50) return local.minimumWh;
  return cloudWh;
}

function peakOf(points: CurvePoint[]): { peak_w: number; peak_at: string } {
  let peak_w = 0;
  let peak_at = "";
  for (const p of points) {
    if (p.solar_w > peak_w) {
      peak_w = p.solar_w;
      peak_at = p.t;
    }
  }
  return { peak_w, peak_at };
}

export async function loadDay(env: Env, date: string): Promise<StickRecord[]> {
  const raw = await env.SOLAR_KV.get(`stick:${date}`);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as StickRecord[];
  } catch {
    return [];
  }
}

/** Stores a pushed batch; returns the number of new records. */
export async function storeRecords(env: Env, incoming: StickRecord[]): Promise<number> {
  const tz = tzMin(env);
  let added = 0;
  for (const [date, recs] of groupByDay(incoming, tz)) {
    const have = await loadDay(env, date);
    const merged = mergeRecords(have, recs);
    if (merged.length === have.length) continue;
    added += merged.length - have.length;
    await env.SOLAR_KV.put(`stick:${date}`, JSON.stringify(merged), { expirationTtl: KEEP_TTL });
  }
  return added;
}

function parseIso(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/.exec(s);
  if (!m) return 0;
  const [, y, mo, d, h, mi, se] = m.map(Number) as unknown as number[];
  return mapping.daysFromCivil(y!, mo!, d!) * 86400 + h! * 3600 + mi! * 60 + se!;
}

/** Month with the given days' totals filled from the stick where `month`
 * has nothing; unfilled days keep their value. Returns true if it changed. */
export function fillMonthDays(month: Month, totals: Map<number, number | null>, preferLocal = false): boolean {
  let changed = false;
  for (const d of month.days) {
    const wh = totals.get(d.day);
    if (wh !== undefined && (preferLocal || (wh !== null && wh > 0)) && !d.not_installed && (preferLocal || !(d.produced_wh && d.produced_wh > 0)) && d.produced_wh !== wh) {
      d.produced_wh = wh;
      changed = true;
    }
  }
  if (changed) {
    month.total_wh = month.days.reduce((a, d) => a + (d.produced_wh ?? 0), 0);
    let best: Month["best_day"] = null;
    for (const d of month.days) if (d.produced_wh != null && (!best || d.produced_wh > best.produced_wh)) best = { day: d.day, produced_wh: d.produced_wh };
    month.best_day = best;
  }
  return changed;
}

/** One read per day supplies both confirmed counters and curve fallbacks. */
export async function monthTotals(env: Env, y: number, m: number): Promise<Map<number, LocalDayYield>> {
  const n = mapping.daysFromCivil(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1, 1) - mapping.daysFromCivil(y, m, 1);
  const days = Array.from({ length: n }, (_, i) => i + 1);
  const lists = await Promise.all(days.map((d) => loadDay(env, `${String(y).padStart(4, "0")}-${pad(m)}-${pad(d)}`)));
  const totals = new Map<number, LocalDayYield>();
  const tz = tzMin(env);
  const prevDate = localDate(mapping.daysFromCivil(y, m, 1) * 86400 - tz * 60 - 1, tz);
  const prevMonthLast = await loadDay(env, prevDate);
  lists.forEach((records, i) => {
    if (!records.length) return;
    const previous = i ? lists[i - 1]! : prevMonthLast;
    totals.set(days[i]!, localDayYield(env, records, previous, tz));
  });
  return totals;
}

export function reconcileMonthWithLocal(month: Month, totals: Map<number, LocalDayYield>, todayDay: number | null): void {
  const selected = new Map<number, number | null>();
  for (const day of month.days) {
    if (day.not_installed || (todayDay !== null && day.day > todayDay)) continue;
    const local = totals.get(day.day);
    const wh = reconcileDayWh(day.produced_wh, local);
    // An empty historical cloud counter does not establish a measured zero.
    const resolvedWh = wh === 0 && day.day !== todayDay && !local?.complete ? null : wh;
    if (resolvedWh !== day.produced_wh) selected.set(day.day, resolvedWh);
  }
  fillMonthDays(month, selected, true);
}

export function monthFromTotals(y: number, m: number, todayDay: number | null, totals: Map<number, LocalDayYield>): Month {
  const n = mapping.daysFromCivil(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1, 1) - mapping.daysFromCivil(y, m, 1);
  const days: MonthDay[] = [];
  for (let d = 1; d <= n; d++) {
    const future = todayDay !== null && d > todayDay;
    days.push({ day: d, produced_wh: future ? null : reconcileDayWh(null, totals.get(d)), not_installed: false });
  }
  const month: Month = { month: m, year: y, days, total_wh: 0, best_day: null };
  month.total_wh = days.reduce((a, d) => a + (d.produced_wh ?? 0), 0);
  for (const d of days) if (d.produced_wh && (!month.best_day || d.produced_wh > month.best_day.produced_wh)) month.best_day = { day: d.day, produced_wh: d.produced_wh };
  return month;
}

/**
 * Folds the stick's records into a polled `state` when they are newer than
 * what it holds. Returns true if anything changed. `nowSec` is real time.
 */
export async function overlayStick(env: Env, state: State, nowSec: number, cloudAvailable = false): Promise<boolean> {
  if (!stickEnabled(env)) return false;
  const tz = tzMin(env);
  const todayD = localDate(nowSec, tz);
  const yesterdayD = localDate(nowSec - 86400, tz);
  const [today, yesterday] = await Promise.all([loadDay(env, todayD), loadDay(env, yesterdayD)]);
  const latest = today[today.length - 1] ?? yesterday[yesterday.length - 1];
  // A fresh stick wins; a successful cloud poll is the fallback when it is stale.
  const fresh = !!latest && nowSec - latest.t >= -60 && nowSec - latest.t <= STICK_FRESH_S;
  const useCloud = !latest || (!fresh && (cloudAvailable || (state.live.solar_w > 0 && latest.t <= parseIso(state.live.updated_at))));

  const price = state.plant.price_per_kwh;
  if (!useCloud && latest) {
    state.has_meter = false;
    state.live = { solar_w: fresh ? latest.ac_w : 0, home_w: null, export_w: null, import_w: null, updated_at: mapping.isoFromUnix(latest.t), source: "stick" };
    if (fresh) state.status = "ok";
  }

  const tPoints = dayCurve(today, tz);
  const yPoints = dayCurve(yesterday, tz);
  const beforeYesterday = await loadDay(env, localDate(nowSec - 2 * 86400, tz));
  const estimatedMorning = missingMorningWh(env, today, yesterday, tz);
  const producedToday = dayProducedWh(today) + estimatedMorning;
  const producedYesterday = dayProducedWh(yesterday) + missingMorningWh(env, yesterday, beforeYesterday, tz);
  if (!useCloud) state.today = {
    series: tPoints,
    produced_wh: producedToday,
    ...(estimatedMorning ? { estimated_morning_wh: estimatedMorning } : {}),
    earned: price !== null ? (producedToday / 1000) * price : null,
    ...peakOf(tPoints),
    vs_yesterday_wh: null,
    home_wh: null,
    exported_wh: null,
    imported_wh: null,
  };
  if (yPoints.length && (!useCloud || completeLocalDay(env, yesterday, beforeYesterday, tz))) {
    state.yesterday = { series: yPoints, produced_wh: producedYesterday };
    const cutoff = localHHMM(nowSec, tz);
    state.today.vs_yesterday_wh = state.today.produced_wh - mapping.energyUpTo(yPoints, cutoff);
  }

  // Keep the month calendar current: every stored stick day this month fills
  // a day the cloud left empty (up to 31 KV reads a poll, well inside the
  // read budget), and today's figure always comes from the stick.
  const [ty, tm, td] = mapping.civilFromDays(Math.floor((nowSec + tz * 60) / 86400));
  if (state.month.days.length && state.month.year === ty && state.month.month === tm) {
    const totals = await monthTotals(env, ty, tm);
    if (!useCloud) totals.set(td, { wh: producedToday, complete: true, minimumWh: 0, estimatedMorningWh: estimatedMorning });
    reconcileMonthWithLocal(state.month, totals, td);

    // Keep the yearly chart aligned with the corrected current-month
    // calendar. WAAREE's yearly report can lag far behind the stick-backed
    // month total even when both are part of the same poll result.
    if (state.year.year === ty) {
      const ym = state.year.months.find((entry) => entry.month === tm);
      if (ym && !ym.not_installed) ym.produced_wh = state.month.total_wh;
    }
  }
  return !useCloud;
}

const LINK_MODES = new Set(["relaying", "down", "off", "unknown"]);
// While the gateway is alive it pushes at least once every push interval
// (5 min), but rewriting `stick_link` on each push would burn the KV budget.
// Refresh `seen` at most this often; it stays well inside the UI's staleness
// window even if one refresh is missed.
const LINK_SEEN_REFRESH_S = 20 * 60;

/** Validates the `link` object a gateway push carries. `nowSec` is when the
 * push arrived, which becomes `seen`. */
export function parseLink(x: unknown, nowSec: number): WaareeLink | null {
  if (!x || typeof x !== "object") return null;
  const o = x as Record<string, unknown>;
  const since = num(o.since);
  if (typeof o.mode !== "string" || !LINK_MODES.has(o.mode) || since === null || since < 1577836800) return null;
  return { mode: o.mode as WaareeLink["mode"], since: mapping.isoFromUnix(since), seen: mapping.isoFromUnix(nowSec) };
}

export async function loadLink(env: Env): Promise<WaareeLink | null> {
  if (!stickEnabled(env)) return null;
  const raw = await env.SOLAR_KV.get("stick_link");
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Partial<WaareeLink>;
    // A link stored before `seen` existed is not usable as a live claim.
    if (typeof o.mode !== "string" || !LINK_MODES.has(o.mode) || typeof o.since !== "string" || typeof o.seen !== "string") return null;
    return o as WaareeLink;
  } catch {
    return null;
  }
}

/** Stores the link when its mode changes, and otherwise refreshes `seen`
 * only once it is LINK_SEEN_REFRESH_S old. Returns true if it wrote. */
export async function storeLink(env: Env, link: WaareeLink): Promise<boolean> {
  const have = await loadLink(env);
  if (have && have.mode === link.mode && parseIso(link.seen) - parseIso(have.seen) < LINK_SEEN_REFRESH_S) return false;
  await env.SOLAR_KV.put("stick_link", JSON.stringify(link));
  return true;
}
