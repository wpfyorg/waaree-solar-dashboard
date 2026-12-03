import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { dayDetail, monthDetail } from "../src/history";
import { mockPoll } from "../src/mock";
import type { State } from "../src/model";
import { runPoll } from "../src/poll";

const DATE = "2026-09-26";
const NOW = Date.parse(`${DATE}T07:10:00Z`) / 1000;

function setup() {
  const values = new Map<string, string>();
  const env = {
    MOCK: "1",
    MOCK_SCENARIO: "design",
    MOCK_NOW: `${DATE}T12:40`,
    FORECAST: "0",
    SOLAR_KV: {
      get: async (key: string) => values.get(key) ?? null,
      put: async (key: string, value: string) => { values.set(key, value); },
    },
  } as Env;
  const save = (state: State) => values.set("state", JSON.stringify(state));
  const read = () => JSON.parse(values.get("state")!) as State;
  return { env, read, save };
}

describe("current solar production", () => {
  it("publishes the daily yield in the calendar and year after full and partial polls", async () => {
    const { env, read } = setup();
    await runPoll(env);
    const state = read();
    expect(state.today.produced_wh).toBe(14_000);
    expect(state.month.days.find(d => d.day === 26)?.produced_wh).toBe(14_000);
    expect(state.month.total_wh).toBe(348_500);
    expect(state.year.months.find(m => m.month === 9)?.produced_wh).toBe(348_500);

    env.MOCK_SCENARIO = "night";
    env.MOCK_NOW = `${DATE}T20:30`;
    await runPoll(env);
    const night = read();
    expect(night.today.produced_wh).toBe(18_200);
    expect(night.month.days.find(d => d.day === 26)?.produced_wh).toBe(18_200);
    expect(night.month.total_wh).toBe(352_700);
    expect(night.year.months.find(m => m.month === 9)?.produced_wh).toBe(352_700);
  });

  it("reconciles a previously saved calendar on read and serves today's counter without a curve", async () => {
    const { env, save, read } = setup();
    const state = mockPoll("design", true, true, 0, NOW);
    state.today.series = [];
    state.today.produced_wh = 29_000;
    save(state);

    const [day, month] = await Promise.all([dayDetail(env, DATE), monthDetail(env, "2026-09")]);
    expect(day.produced_wh).toBe(29_000);
    expect(day.series).toEqual([]);
    expect(month.days.find(d => d.day === 26)?.produced_wh).toBe(day.produced_wh);
    expect(month.total_wh).toBe(363_500);
    expect(month.best_day).toEqual({ day: 26, produced_wh: 29_000 });
    expect(read().month.total_wh).toBe(334_500);
  });
});
