import { describe, expect, it } from 'vitest';
import { dayDetail, monthDetail, syncClosedYearMonths } from '../src/history';
import { unconfiguredState } from '../src/model';

const dayStart = Date.UTC(2025, 9, 6, 18, 30) / 1000;
function samples(endHour = 18) {
  return Array.from({ length: (endHour - 6) * 12 + 1 }, (_, i) => ({
    t: dayStart + 6 * 3600 + i * 300, ac_w: 1000, grid_v: 230, hz: 50,
    pv_v: 250, pv_a: 1, temp_a: 30, life_wh: 500000 + Math.round(i * 1000 / 12 / 100) * 100, state: 2,
  }));
}
function setup(records, cloudWh = 99000, cachedDay = true) {
  const day = { date: '2025-10-07', series: [{ t: '12:00', solar_w: 99 }], produced_wh: cloudWh, peak_w: 99, peak_at: '12:00', sunrise: '06:00', sunset: '18:00', weather: null, events: [] };
  const month = { year: 2025, month: 10, days: [{ day: 7, produced_wh: cloudWh, not_installed: false }], total_wh: cloudWh, best_day: { day: 7, produced_wh: cloudWh } };
  const data = new Map([['stick:2025-10-07', JSON.stringify(records)], ['month:2025-10', JSON.stringify(month)]]);
  if (cachedDay) data.set('day2:2025-10-07', JSON.stringify(day));
  return { INGEST_TOKEN: 'test', TZ_OFFSET_MIN: '330', FORECAST: '0', INVERTER_KW: '3.3', SOLAR_KV: { get: async k => data.get(k) ?? null, put: async () => {} } };
}
describe('cached history source priority', () => {
  it('prefers a complete local day over cached cloud day and month totals', async () => {
    const env = setup(samples());
    const day = await dayDetail(env, '2025-10-07');
    const month = await monthDetail(env, '2025-10');
    expect(day.series.length).toBeGreaterThan(100);
    expect(day.produced_wh).toBeCloseTo(12000, -2);
    expect(month.days[0].produced_wh).toBeCloseTo(12000, -2);
    expect(month.total_wh).toBe(month.days[0].produced_wh);
  });
  it('keeps cached cloud totals when local historical coverage is incomplete', async () => {
    const env = setup(samples(12));
    expect((await dayDetail(env, '2025-10-07')).produced_wh).toBe(99000);
    expect((await monthDetail(env, '2025-10')).total_wh).toBe(99000);
  });

  it.each([true, false])('fills a zero cloud total with recorded yield despite a sample gap (cached day: %s)', async (cachedDay) => {
    const records = samples().filter((_, i) => i < 36 || i > 39);
    const env = setup(records, 0, cachedDay);
    const day = await dayDetail(env, '2025-10-07');
    const month = await monthDetail(env, '2025-10');
    expect(day.produced_wh).toBe(12000);
    expect(month.days[0].produced_wh).toBe(day.produced_wh);
    expect(month.total_wh).toBe(day.produced_wh);
    expect(month.best_day).toEqual({ day: 7, produced_wh: 12000 });
  });

  it('uses a positive cloud month total for a partial day when there is no cached day', async () => {
    const env = setup(samples(12), 99000, false);
    expect((await dayDetail(env, '2025-10-07')).produced_wh).toBe(99000);
  });

  it.each([12, 18])('distinguishes an unconfirmed zero from complete zero readings (last hour: %s)', async (lastHour) => {
    const env = setup(samples(lastHour).map(r => ({ ...r, ac_w: 0, life_wh: 500000 })), 0);
    const confirmed = lastHour === 18 ? 0 : null;
    expect((await dayDetail(env, '2025-10-07')).produced_wh).toBe(confirmed);
    const month = await monthDetail(env, '2025-10');
    expect(month.days[0].produced_wh).toBe(confirmed);
    expect(month.total_wh).toBe(0);
  });

  it('uses a larger validated inverter reading when the cloud only has part of the day', async () => {
    const records = samples().filter((_, i) => i < 36 || i > 39);
    const env = setup(records, 6000);
    expect((await dayDetail(env, '2025-10-07')).produced_wh).toBe(12000);
    expect((await monthDetail(env, '2025-10')).total_wh).toBe(12000);
  });

  it('keeps positive cloud totals when the incomplete local curve lacks a valid counter', async () => {
    const records = samples().filter((_, i) => i < 36 || i > 39).map(r => ({ ...r, life_wh: 0 }));
    const env = setup(records, 6000, false);
    expect((await dayDetail(env, '2025-10-07')).produced_wh).toBe(6000);
    expect((await monthDetail(env, '2025-10')).total_wh).toBe(6000);
  });

  it('rolls up closed months on first load and preserves them across fresh cloud polls', async () => {
    const now = Date.parse('2025-11-01T08:00:00Z') / 1000;
    const freshYear = () => {
      const state = unconfiguredState('2025-11-01T08:00:00Z');
      state.year = { year: 2025, months: [
        { month: 9, produced_wh: null, not_installed: true },
        { month: 10, produced_wh: 0, not_installed: false },
        { month: 11, produced_wh: 2000, not_installed: false },
        { month: 12, produced_wh: null, not_installed: false },
      ], since_install_wh: 0 };
      return state;
    };
    const env = setup(samples(), 0);
    const old = freshYear();
    await syncClosedYearMonths(env, old, null, now);
    expect(old.year.months.map(m => m.produced_wh)).toEqual([null, 12000, 2000, null]);

    const next = freshYear();
    await syncClosedYearMonths(env, next, old, now + 300);
    expect(next.year.months).toEqual(old.year.months);
    expect(next.year.closed_months_checked_at).toBe(old.year.closed_months_checked_at);
  });
});
