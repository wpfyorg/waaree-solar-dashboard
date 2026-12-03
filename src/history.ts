// On-demand history for the calendar: any past day's production curve
// (GET /api/day?date=YYYY-MM-DD) and any month's daily totals
// (GET /api/month?ym=YYYY-MM). Both reuse the cron poller's stored WAAREE
// token (and save it back if a re-login happened) so they never fight the
// poller for the session. Finished days/months never change, so they are
// cached in KV; the current day/month is served from the polled `state`.
//
// KV keys:
//   station_id      - WAAREE stationID, written by poll.ts when it changes
//   day2:YYYY-MM-DD - cached DayDetail for a finished day (v2: counter
//                     totals, weather and reconstructed outages)
//   month:YYYY-MM   - cached Month for a finished month

import { Client, ClientError } from "./client";
import type { Env } from "./env";
import { isMock } from "./env";
import { findOutages, updateEvents } from "./events";
import { buildDay, DEFAULT_PR, fetchOpenMeteo, mockWeather, panelSetup } from "./forecast";
import * as mapping from "./mapping";
import type { CurvePoint, DayWeather, LogEvent, Month, State } from "./model";
import * as sun from "./sun";
import { dayCurve, loadDay, localDate, localDayYield, monthFromTotals, monthTotals, reconcileDayWh, reconcileMonthWithLocal, stickEnabled, tzMin } from "./stick";

const DAY_CACHE_TTL = 400 * 86400;
const MONTH_CACHE_TTL = 400 * 86400;
const CLOSED_MONTHS_INTERVAL = 60 * 60;

export interface DayDetail {
  date: string;
  series: CurvePoint[];
  produced_wh: number | null;
  estimated_morning_wh?: number;
  peak_w: number;
  peak_at: string;
  sunrise: string;
  sunset: string;
  weather: DayWeather | null;
  // Power cuts and silences found in this day's curve against its real
  // weather, plus any WAAREE alarms logged that day. Newest first.
  events: LogEvent[];
}

export class BadRequest extends Error {}

function pad(n: number, w = 2): string {
  return String(n).padStart(w, "0");
}

function todayIst(env: Env, state: State | null): [number, number, number] {
  const mockNow = isMock(env) && state ? Date.parse(state.server_now) : NaN;
  return mapping.civilToday(Math.floor((Number.isFinite(mockNow) ? mockNow : Date.now()) / 1000));
}

async function getState(env: Env): Promise<State | null> {
  const raw = await env.SOLAR_KV.get("state");
  if (!raw) return null;
  const state = JSON.parse(raw) as State;
  mapping.syncCurrentProduction(state);
  return state;
}

function installDate(state: State | null): [number, number, number] | null {
  const s = state?.plant.install_date;
  if (!s) return null;
  const [y, m, d] = s.split("-").map(Number);
  return y && m && d ? [y, m, d] : null;
}

/** Runs `fn` with a Client holding the poller's token; persists the token
 * afterwards only if a re-login changed it. */
async function withClient<T>(env: Env, fn: (c: Client, stationId: string) => Promise<T>): Promise<T> {
  if (!env.WAAREE_USERNAME || !env.WAAREE_PASSWORD_MD5) {
    throw ClientError.api(-1, "not configured");
  }
  const stored = await env.SOLAR_KV.get("token");
  const client = new Client(env.WAAREE_USERNAME, env.WAAREE_PASSWORD_MD5, stored);
  if (!client.hasToken()) await client.login();
  try {
    let stationId = await env.SOLAR_KV.get("station_id");
    if (!stationId) {
      const list = await client.plantList();
      stationId = list.plants?.[0]?.stationID ?? null;
      if (!stationId) throw ClientError.api(-1, "no plant found on this account");
      await env.SOLAR_KV.put("station_id", stationId);
    }
    return await fn(client, stationId);
  } finally {
    const t = client.getToken();
    if (t && t !== stored) await env.SOLAR_KV.put("token", t);
  }
}

function parseDate(s: string | null): [number, number, number] {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s ?? "");
  if (!m) throw new BadRequest("date must be YYYY-MM-DD");
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const back = mapping.civilFromDays(mapping.daysFromCivil(y, mo, d));
  if (back[0] !== y || back[1] !== mo || back[2] !== d) throw new BadRequest("invalid date");
  return [y, mo, d];
}

function parseYm(s: string | null): [number, number] {
  const m = /^(\d{4})-(\d{2})$/.exec(s ?? "");
  if (!m) throw new BadRequest("ym must be YYYY-MM");
  const [y, mo] = [Number(m[1]), Number(m[2])];
  if (mo < 1 || mo > 12) throw new BadRequest("invalid month");
  return [y, mo];
}

export async function dayDetail(env: Env, dateParam: string | null): Promise<DayDetail> {
  const [y, m, d] = parseDate(dateParam);
  const date = `${y}-${pad(m)}-${pad(d)}`;
  const state = await getState(env);
  const [ty, tm, td] = todayIst(env, state);
  const dayNum = mapping.daysFromCivil(y, m, d);
  const todayNum = mapping.daysFromCivil(ty, tm, td);
  if (dayNum > todayNum) throw new BadRequest("date is in the future");

  const lat = parseFloat(env.LAT) || sun.DEFAULT_LAT;
  const lon = parseFloat(env.LON) || sun.DEFAULT_LON;
  const { sunrise, sunset } = sun.sunTimes(lat, lon, y, m, d);
  // Alarms only exist in the kept log; everything else is worked out below.
  const alarms = (state?.events ?? []).filter((e) => e.date === date && e.kind === "alarm");
  const empty = { series: [], produced_wh: 0, peak_w: 0, peak_at: "", sunrise, sunset, weather: null, events: [] };

  const inst = installDate(state);
  if (inst && dayNum < mapping.daysFromCivil(...inst)) return { date, ...empty };

  // Today is live: the polled state already has its curve, log and forecast.
  const stateDay = state ? mapping.civilToday(Math.floor(Date.parse(state.server_now) / 1000)) : null;
  if (state && state.status !== "unconfigured" && dayNum === todayNum &&
      stateDay?.[0] === y && stateDay[1] === m && stateDay[2] === d) {
    const t = state.today;
    const f = state.forecast?.today.date === date ? state.forecast.today : null;
    return {
      date,
      series: t.series,
      produced_wh: t.produced_wh,
      ...(t.estimated_morning_wh ? { estimated_morning_wh: t.estimated_morning_wh } : {}),
      peak_w: t.peak_w,
      peak_at: t.peak_at,
      sunrise,
      sunset,
      weather: f
        ? { code: f.weather_code, cloud_pct: f.cloud_pct, precip_mm: f.precip_mm, temp_min: f.temp_min, temp_max: f.temp_max }
        : null,
      events: (state.events ?? []).filter((e) => e.date === date),
    };
  }

  const key = `day2:${date}`;
  const hasStick = stickEnabled(env);
  const stickRecs = hasStick ? await loadDay(env, date) : [];
  const tz = tzMin(env);
  const first = stickRecs[0];
  const previous = first ? await loadDay(env, localDate(first.t - 86400, tz)) : [];
  const local = first ? localDayYield(env, stickRecs, previous, tz) : undefined;
  const fromStick = local && (stickRecs.length >= 3 || local.wh > 0);
  const cached = await env.SOLAR_KV.get(key);
  if (cached && !local?.complete) {
    const day = JSON.parse(cached) as DayDetail;
    if (reconcileDayWh(day.produced_wh, local) === day.produced_wh) {
      if (hasStick && dayNum < todayNum && day.produced_wh === 0) day.produced_wh = null;
      return withAlarms(day, alarms);
    }
  }

  let series: CurvePoint[];
  let curveWh: number;
  if (fromStick) {
    series = dayCurve(stickRecs, tz);
    curveWh = local.wh;
  } else if (state && dayNum === todayNum - 1 && state.yesterday.series.length) {
    series = state.yesterday.series;
    curveWh = state.yesterday.produced_wh;
  } else if (isMock(env)) {
    series = state?.yesterday.series ?? [];
    curveWh = state?.yesterday.produced_wh ?? 0;
  } else {
    const raw = await withClient(env, (c, sid) => c.historyRawDay(sid, ["pvPower"], y, m, d));
    const curve = mapping.curveFromHistory(raw, false);
    series = curve.points;
    curveWh = curve.produced_wh;
  }

  // Use the same yield as the calendar unless local coverage is complete.
  let counterWh: number | null = null;
  if (!local?.complete) {
    try {
      const month = await monthDetail(env, `${y}-${pad(m)}`);
      counterWh = month.days.find((x) => x.day === d)?.produced_wh ?? null;
    } catch {
      // Fall back to the recorded yield or the curve when no report is available.
    }
  }
  const resolvedWh = reconcileDayWh(counterWh, local);
  const unknown = hasStick && dayNum < todayNum && !resolvedWh && !local?.complete;
  const producedWh = unknown ? null : resolvedWh ?? curveWh;

  // What the weather allowed that day, to find cuts in the curve.
  let weather: DayWeather | null = null;
  let events: LogEvent[] = [];
  let weatherOk = env.FORECAST === "0";
  const setup = state ? panelSetup(env, state.plant) : null;
  if (setup && env.FORECAST !== "0") {
    try {
      const w = isMock(env) ? mockWeather(setup, [date]) : await fetchOpenMeteo(setup, { start: date, end: date });
      const day = buildDay(setup, date, w.slots.filter((s) => s.date === date), w.daily[date] ?? null, state?.forecast?.pr ?? DEFAULT_PR, true);
      weather = w.daily[date] ?? null;
      const outages = findOutages({ series, forecast: day.series, sunrise, sunset, nowMin: 24 * 60, capacityW: setup.inverterW });
      events = updateEvents([], date, outages, []);
      weatherOk = true;
    } catch (e) {
      console.error("day weather failed:", e instanceof Error ? e.message : String(e));
    }
  }

  const detail: DayDetail = {
    date,
    series,
    produced_wh: producedWh,
    ...(local?.estimatedMorningWh && producedWh === local.wh ? { estimated_morning_wh: local.estimatedMorningWh } : {}),
    ...peakOf(series),
    sunrise,
    sunset,
    weather,
    events,
  };
  // Cache a finished day once everything it needs has arrived.
  if (dayNum < todayNum && weatherOk && counterWh !== null && !fromStick && !isMock(env)) {
    await env.SOLAR_KV.put(key, JSON.stringify(detail), { expirationTtl: DAY_CACHE_TTL });
  }
  return withAlarms(detail, alarms);
}

function withAlarms(detail: DayDetail, alarms: LogEvent[]): DayDetail {
  if (!alarms.length) return detail;
  const events = [...detail.events, ...alarms].sort((a, b) => b.from.localeCompare(a.from));
  return { ...detail, events };
}

function peakOf(series: CurvePoint[]): { peak_w: number; peak_at: string } {
  let peak_w = 0;
  let peak_at = "";
  for (const p of series) {
    if (p.solar_w > peak_w) {
      peak_w = p.solar_w;
      peak_at = p.t;
    }
  }
  return { peak_w, peak_at };
}

export async function monthDetail(env: Env, ymParam: string | null): Promise<Month> {
  const [y, m] = parseYm(ymParam);
  const state = await getState(env);
  const [ty, tm, td] = todayIst(env, state);
  if (y * 12 + m > ty * 12 + tm) throw new BadRequest("month is in the future");

  return resolvedMonth(env, state, y, m, y === ty && m === tm ? td : null);
}

async function resolvedMonth(env: Env, state: State | null, y: number, m: number, todayDay: number | null): Promise<Month> {
  const isCurrent = todayDay !== null;
  if (isCurrent && state && state.month.year === y && state.month.month === m && state.month.days.length) {
    return state.month;
  }

  const inst = installDate(state);
  const beforeInstall = (yy: number, mm: number, dd: number) =>
    inst ? mapping.daysFromCivil(yy, mm, dd) < mapping.daysFromCivil(...inst) : false;

  const key = `month:${y}-${pad(m)}`;
  if (!isCurrent) {
    const cached = await env.SOLAR_KV.get(key);
    if (cached) {
      const month = JSON.parse(cached) as Month;
      if (stickEnabled(env)) reconcileMonthWithLocal(month, await monthTotals(env, y, m), todayDay);
      return month;
    }
  }

  if (isMock(env)) {
    return { ...(state?.month ?? { days: [], total_wh: 0, best_day: null }), month: m, year: y } as Month;
  }

  let month: Month;
  try {
    const report = await withClient(env, (c, sid) => c.historyReport(sid, "month", ["generation"], y, m));
    month = mapping.monthFromReport(report, y, m, todayDay, beforeInstall);
    // A month is only final once it's over and its data has arrived.
    if (!isCurrent && month.days.length) {
      await env.SOLAR_KV.put(key, JSON.stringify(month), { expirationTtl: MONTH_CACHE_TTL });
    }
  } catch (e) {
    // WAAREE unreachable: whatever the stick recorded is better than an error.
    if (!stickEnabled(env)) throw e;
    const totals = await monthTotals(env, y, m);
    if (totals.size === 0) throw e;
    return monthFromTotals(y, m, todayDay, totals);
  }
  if (stickEnabled(env)) reconcileMonthWithLocal(month, await monthTotals(env, y, m), todayDay);
  return month;
}

/** Publish the same closed-month totals as the calendar, without re-reading history every poll. */
export async function syncClosedYearMonths(env: Env, state: State, previous: State | null, now: number): Promise<void> {
  if (!stickEnabled(env) || isMock(env)) return;
  const [y, activeMonth] = mapping.civilToday(now);
  if (state.year.year !== y) return;
  const months = state.year.months.filter(entry => !entry.not_installed && entry.month < activeMonth);
  if (!months.length) return;

  const previousYear = previous?.year.year === y ? previous.year : null;
  const checkedAt = Date.parse(previousYear?.closed_months_checked_at ?? "") / 1000;
  const fresh = Number.isFinite(checkedAt) && checkedAt <= now && now - checkedAt < CLOSED_MONTHS_INTERVAL
    && mapping.civilToday(checkedAt)[1] === activeMonth;
  for (const entry of months) {
    const lastKnown = previousYear?.months.find(m => m.month === entry.month);
    if (lastKnown && Number.isFinite(checkedAt)) entry.produced_wh = lastKnown.produced_wh;
    if (fresh) continue;
    try {
      const month = await resolvedMonth(env, state, y, entry.month, null);
      if (month.days.length) {
        entry.produced_wh = month.days.some(d => !d.not_installed && d.produced_wh !== null) ? month.total_wh : null;
      }
    } catch {
      // Keep the last known total and refresh history on the next interval.
    }
  }
  state.year.closed_months_checked_at = fresh ? previousYear!.closed_months_checked_at : mapping.isoFromUnix(now);
}
