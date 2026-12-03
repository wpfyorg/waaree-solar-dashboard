import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { handleIngest } from "../src/ingest";
import { unconfiguredState } from "../src/model";
import {
  dayProducedWh,
  fillMonthDays,
  loadLink,
  localDate,
  localHHMM,
  mergeRecords,
  missingMorningWh,
  overlayStick,
  parseLink,
  parseRecord,
  storeLink,
  type StickRecord,
} from "../src/stick";

class FakeKV {
  store = new Map<string, string>();
  puts = 0;
  async get(k: string) {
    return this.store.get(k) ?? null;
  }
  async put(k: string, v: string) {
    this.puts++;
    this.store.set(k, v);
  }
}

function env(kv: FakeKV, over: Partial<Env> = {}): Env {
  return { SOLAR_KV: kv as unknown as KVNamespace, TZ_OFFSET_MIN: "330", INGEST_TOKEN: "sekrit", ...over } as Env;
}

// 2026-10-08 00:00 IST
const DAY0 = Date.UTC(2026, 9, 7, 18, 30) / 1000;

function rec(offsetS: number, ac_w: number, life_wh = 0): StickRecord {
  return { t: DAY0 + offsetS, ac_w, grid_v: 230, hz: 50, pv_v: 250, pv_a: 1, temp_a: 30, life_wh, state: 2 };
}

/** Samples every 5 minutes from 06:00 to 12:00 ramping to `peak` W. */
function morning(peak = 2000, life0 = 600_000): StickRecord[] {
  const out: StickRecord[] = [];
  let life = life0;
  for (let s = 6 * 3600; s <= 12 * 3600; s += 300) {
    const w = Math.round(peak * Math.sin(((s - 6 * 3600) / (12 * 3600 - 6 * 3600)) * (Math.PI / 2)));
    out.push(rec(s, w, life));
    life += (w * 300) / 3600;
  }
  return out.map((r) => ({ ...r, life_wh: Math.round(r.life_wh / 100) * 100 }));
}

describe("local time", () => {
  it("maps real time to plant-local date and clock", () => {
    expect(localDate(DAY0 + 3600, 330)).toBe("2026-10-08");
    expect(localDate(DAY0 - 1, 330)).toBe("2026-10-07");
    expect(localHHMM(DAY0 + 6 * 3600 + 25 * 60, 330)).toBe("06:25");
  });
});

describe("parseRecord", () => {
  const now = DAY0 + 3600;
  it("accepts a gateway record and rejects junk", () => {
    expect(parseRecord({ t: DAY0, ac_w: 100.4, life_wh: 5 }, now)).toMatchObject({ t: DAY0, ac_w: 100, life_wh: 5 });
    expect(parseRecord(null, now)).toBeNull();
    expect(parseRecord({ t: "x", ac_w: 1 }, now)).toBeNull();
    expect(parseRecord({ t: 5, ac_w: 1 }, now)).toBeNull(); // 1970
    expect(parseRecord({ t: now + 3 * 86400, ac_w: 1 }, now)).toBeNull();
    expect(parseRecord({ t: DAY0, ac_w: -3 }, now)).toBeNull();
  });
});

describe("mergeRecords", () => {
  it("dedupes within a minute, keeps order, ignores resends", () => {
    const a = [rec(100, 1), rec(400, 2)];
    const m = mergeRecords(a, [rec(430, 9), rec(250, 5), rec(100, 1), rec(700, 3)]);
    expect(m.map((r) => r.t - DAY0)).toEqual([100, 250, 400, 700]);
    expect(m[2]!.ac_w).toBe(2); // the held record wins over the near-duplicate
  });
});

describe("dayProducedWh", () => {
  it("uses the lifetime counter and agrees with the integral", () => {
    const d = morning();
    const counter = d[d.length - 1]!.life_wh - d[0]!.life_wh;
    expect(dayProducedWh(d)).toBe(counter);
    let integ = 0;
    for (let i = 1; i < d.length; i++) integ += ((d[i]!.ac_w + d[i - 1]!.ac_w) / 2) * (300 / 3600);
    expect(Math.abs(counter - integ) / integ).toBeLessThan(0.02);
  });
  it("falls back to the integral without a usable counter", () => {
    const d = morning().map((r) => ({ ...r, life_wh: 0 }));
    expect(dayProducedWh(d)).toBeGreaterThan(5000);
    expect(dayProducedWh([])).toBe(0);
  });
  it("does not integrate across a long silence", () => {
    const d = [rec(0, 1000), rec(300, 1000), rec(5 * 3600, 1000)].map((r) => ({ ...r, life_wh: 0 }));
    expect(dayProducedWh(d)).toBeCloseTo(1000 * (300 / 3600), 3);
  });
  it("rejects an implausible lifetime jump on a late backlog record", () => {
    const d = morning();
    let integ = 0;
    for (let i = 1; i < d.length; i++) {
      integ += ((d[i]!.ac_w + d[i - 1]!.ac_w) / 2) * ((d[i]!.t - d[i - 1]!.t) / 3600);
    }
    const last = d[d.length - 1]!;
    d.push({ ...last, t: last.t + 5060, ac_w: 0, life_wh: last.life_wh + 166_800, state: 3 });
    expect(dayProducedWh(d)).toBeCloseTo(integ, 3);
  });
});

describe("morning counter recovery", () => {
  const e = env(new FakeKV(), { INVERTER_KW: "3.3" });
  const previous = [rec(-5 * 3600, 0, 934_900)]; // yesterday, 19:00
  const today = [rec(11 * 3600 + 32 * 60, 3048, 944_000), rec(11 * 3600 + 37 * 60, 1130, 944_100)];
  it("recovers the counter difference before the first sample", () => {
    expect(missingMorningWh(e, today, previous, 330)).toBe(9100);
  });
  it("rejects missing, daytime, or physically impossible baselines", () => {
    expect(missingMorningWh(e, today, [], 330)).toBe(0);
    expect(missingMorningWh(e, today, [rec(-12 * 3600, 0, 934_900)], 330)).toBe(0);
    expect(missingMorningWh(e, today, [rec(-5 * 3600, 0, 900_000)], 330)).toBe(0);
    expect(missingMorningWh(e, [today[0]!, { ...today[1]!, life_wh: 1_000_000 }], previous, 330)).toBe(0);
  });
});

describe("POST /api/ingest", () => {
  const post = (kv: FakeKV, body: unknown, token = "sekrit", over: Partial<Env> = {}) =>
    handleIngest(
      new Request("https://x/api/ingest", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
      env(kv, over)
    );

  it("rejects bad tokens, wrong methods, and when not configured", async () => {
    const kv = new FakeKV();
    expect((await post(kv, { records: [] }, "nope")).status).toBe(401);
    expect((await post(kv, { records: [] }, "sekrit", { INGEST_TOKEN: undefined })).status).toBe(404);
    const get = await handleIngest(new Request("https://x/api/ingest"), env(kv));
    expect(get.status).toBe(405);
    expect((await post(kv, { nope: 1 })).status).toBe(400);
    expect(kv.puts).toBe(0);
  });

  it("stores per local day, dedupes resends, writes once per day touched", async () => {
    const kv = new FakeKV();
    const yday = [{ ...rec(-3600, 500, 100) }];
    const recs = [...yday, ...morning()];
    const r1 = await (await post(kv, { records: recs })).json();
    expect(r1).toMatchObject({ ok: true, received: recs.length, valid: recs.length, added: recs.length });
    expect(kv.puts).toBe(2);
    expect([...kv.store.keys()].sort()).toEqual(["stick:2026-10-07", "stick:2026-10-08"]);
    const again = await (await post(kv, { records: recs })).json();
    expect(again).toMatchObject({ added: 0 });
    expect(kv.puts).toBe(2); // nothing new, nothing written
  });
});

describe("WAAREE link", () => {
  const post = (kv: FakeKV, body: unknown) =>
    handleIngest(new Request("https://x", { method: "POST", headers: { Authorization: "Bearer sekrit" }, body: JSON.stringify(body) }), env(kv));
  const since = DAY0 + 100;

  it("is stored on change only, with no records needed", async () => {
    const kv = new FakeKV();
    expect(await loadLink(env(kv))).toBeNull();
    expect(await (await post(kv, { records: [], link: { mode: "down", since } })).json()).toMatchObject({ link_changed: true });
    expect(kv.puts).toBe(1);
    expect(await loadLink(env(kv))).toMatchObject({ mode: "down", since: "2026-10-07T18:31:40Z" });
    expect(await (await post(kv, { records: [], link: { mode: "down", since: since + 60 } })).json()).toMatchObject({ link_changed: false });
    expect(kv.puts).toBe(1);
    await post(kv, { records: [], link: { mode: "relaying", since: since + 120 } });
    expect((await loadLink(env(kv)))!.mode).toBe("relaying");
    expect(kv.puts).toBe(2);
  });

  it("refreshes last-seen at most every 20 minutes", async () => {
    const kv = new FakeKV();
    const link = (at: number) => parseLink({ mode: "relaying", since }, at)!;
    expect(await storeLink(env(kv), link(since))).toBe(true);
    expect(kv.puts).toBe(1);
    expect((await loadLink(env(kv)))!.seen).toBe("2026-10-07T18:31:40Z");
    // Same mode, recent last-seen: a heartbeat must not write.
    expect(await storeLink(env(kv), link(since + 19 * 60))).toBe(false);
    expect(kv.puts).toBe(1);
    expect(await storeLink(env(kv), link(since + 20 * 60))).toBe(true);
    expect(kv.puts).toBe(2);
    expect((await loadLink(env(kv)))!.seen).toBe("2026-10-07T18:51:40Z");
  });

  it("ignores a stored link without last-seen and junk from a gateway", async () => {
    const kv = new FakeKV();
    kv.store.set("stick_link", JSON.stringify({ mode: "relaying", since: "2026-10-07T18:31:40Z" }));
    expect(await loadLink(env(kv))).toBeNull();
    await post(kv, { records: [], link: { mode: "weird", since } });
    await post(kv, { records: [], link: "x" });
    expect(kv.puts).toBe(0);
  });
});

describe("overlayStick", () => {
  const nowSec = DAY0 + 12 * 3600 + 120;

  it("does nothing without data or when ingest is off", async () => {
    const kv = new FakeKV();
    const st = unconfiguredState("2026-10-08T06:30:00Z");
    expect(await overlayStick(env(kv), st, nowSec)).toBe(false);
    await handleIngest(
      new Request("https://x", { method: "POST", headers: { Authorization: "Bearer sekrit" }, body: JSON.stringify({ records: morning() }) }),
      env(kv)
    );
    expect(await overlayStick(env(kv, { INGEST_TOKEN: undefined }), st, nowSec)).toBe(false);
  });

  it("fills live, today, yesterday and the month from the stick when it is fresher", async () => {
    const kv = new FakeKV();
    const e = env(kv);
    const body = { records: [...morning(1800, 500_000).map((r) => ({ ...r, t: r.t - 86400 })), ...morning(2000, 600_000)] };
    await handleIngest(new Request("https://x", { method: "POST", headers: { Authorization: "Bearer sekrit" }, body: JSON.stringify(body) }), e);

    const st = unconfiguredState("2026-10-08T06:30:00Z");
    st.plant.price_per_kwh = 5;
    st.month = {
      year: 2026,
      month: 10,
      total_wh: 0,
      best_day: null,
      days: Array.from({ length: 31 }, (_, i) => ({ day: i + 1, produced_wh: null, not_installed: false })),
    };
    st.year = {
      year: 2026,
      since_install_wh: 900_000,
      months: Array.from({ length: 12 }, (_, i) => ({
        month: i + 1,
        produced_wh: i === 9 ? 191_700 : 0,
        not_installed: false,
      })),
    };
    expect(await overlayStick(e, st, nowSec)).toBe(true);
    expect(st.status).toBe("ok");
    expect(st.has_meter).toBe(false);
    expect(st.live.solar_w).toBe(2000);
    expect(st.live.updated_at).toBe("2026-10-08T06:30:00Z");
    expect(st.today.series[0]).toEqual({ t: "06:00", solar_w: 0 });
    expect(st.today.series[st.today.series.length - 1]).toEqual({ t: "12:00", solar_w: 2000 });
    expect(st.today.peak_w).toBe(2000);
    expect(st.today.peak_at).toBe("11:55"); // first sample to reach the peak
    expect(st.today.produced_wh).toBeGreaterThan(5000);
    expect(st.today.earned).toBeCloseTo((st.today.produced_wh / 1000) * 5, 6);
    expect(st.yesterday.series.length).toBeGreaterThan(50);
    expect(st.month.days[7]!.produced_wh).toBe(st.today.produced_wh); // Oct 8
    expect(st.month.days[6]!.produced_wh).toBe(st.yesterday.produced_wh); // Oct 7
    expect(st.month.total_wh).toBe(st.today.produced_wh + st.yesterday.produced_wh);
    expect(st.month.best_day!.day).toBe(8);
    expect(st.year.months[9]!.produced_wh).toBe(st.month.total_wh);
  });

  it("wins over a newer WAAREE poll with output while fresh", async () => {
    const kv = new FakeKV();
    const e = env(kv);
    await handleIngest(new Request("https://x", { method: "POST", headers: { Authorization: "Bearer sekrit" }, body: JSON.stringify({ records: morning() }) }), e);
    const st = unconfiguredState("2026-10-08T06:31:00Z");
    st.live.updated_at = "2026-10-08T06:31:00Z";
    st.live.solar_w = 1500;
    expect(await overlayStick(e, st, nowSec)).toBe(true);
    expect(st.live.solar_w).toBe(2000);
    expect(st.live.source).toBe("stick");
    expect(st.today.series.length).toBeGreaterThan(50);
  });

  it("falls back to WAAREE with output once the stick is stale", async () => {
    const kv = new FakeKV();
    const e = env(kv);
    await handleIngest(new Request("https://x", { method: "POST", headers: { Authorization: "Bearer sekrit" }, body: JSON.stringify({ records: morning() }) }), e);
    const st = unconfiguredState("2026-10-08T09:00:00Z");
    st.live.updated_at = "2026-10-08T09:00:00Z";
    st.live.solar_w = 1500;
    expect(await overlayStick(e, st, nowSec + 3 * 3600)).toBe(false);
    expect(st.live.solar_w).toBe(1500);
    expect(st.today.series).toHaveLength(0);
  });

  it("accepts zero from a successful cloud poll when local data is stale", async () => {
    const kv = new FakeKV();
    const e = env(kv);
    await handleIngest(new Request("https://x", { method: "POST", headers: { Authorization: "Bearer sekrit" }, body: JSON.stringify({ records: morning() }) }), e);
    const st = unconfiguredState("2026-10-08T09:00:00Z");
    st.live.source = "waaree";
    expect(await overlayStick(e, st, nowSec + 3 * 3600, true)).toBe(false);
    expect(st.live).toMatchObject({ solar_w: 0, source: "waaree" });
  });

  it("takes over from a newer WAAREE poll that only got zeros", async () => {
    const kv = new FakeKV();
    const e = env(kv);
    await handleIngest(new Request("https://x", { method: "POST", headers: { Authorization: "Bearer sekrit" }, body: JSON.stringify({ records: morning() }) }), e);
    const st = unconfiguredState("2026-10-08T06:31:00Z");
    st.live.updated_at = "2026-10-08T06:31:00Z"; // poll time, after the stick's last sample
    expect(await overlayStick(e, st, nowSec)).toBe(true);
    expect(st.live.solar_w).toBe(2000);
    expect(st.today.peak_w).toBe(2000);
  });

  it("fills earlier days of the month from stored stick days", async () => {
    const kv = new FakeKV();
    const e = env(kv);
    const earlier = morning(1500, 400_000).map((r) => ({ ...r, t: r.t - 3 * 86400 })); // Oct 5
    const body = { records: [...earlier, ...morning()] };
    await handleIngest(new Request("https://x", { method: "POST", headers: { Authorization: "Bearer sekrit" }, body: JSON.stringify(body) }), e);
    const st = unconfiguredState("2026-10-08T06:30:00Z");
    st.month = {
      year: 2026,
      month: 10,
      total_wh: 0,
      best_day: null,
      days: Array.from({ length: 31 }, (_, i) => ({ day: i + 1, produced_wh: i < 8 ? 0 : null, not_installed: false })),
    };
    st.month.days[3]!.produced_wh = 1100; // Oct 4: the cloud's own figure stays
    expect(await overlayStick(e, st, nowSec)).toBe(true);
    expect(st.month.days[4]!.produced_wh).toBeGreaterThan(3000); // Oct 5, from the stick
    expect(st.month.days[3]!.produced_wh).toBe(1100);
    expect(st.month.days[5]!.produced_wh).toBe(0); // Oct 6: no stick data, stays 0
    expect(st.month.total_wh).toBe(1100 + st.month.days[4]!.produced_wh! + st.month.days[7]!.produced_wh!);
  });

  it("reports a stale stick as zero output, not ok", async () => {
    const kv = new FakeKV();
    const e = env(kv);
    await handleIngest(new Request("https://x", { method: "POST", headers: { Authorization: "Bearer sekrit" }, body: JSON.stringify({ records: morning() }) }), e);
    const st = unconfiguredState("2026-10-08T09:00:00Z");
    expect(await overlayStick(e, st, nowSec + 3 * 3600)).toBe(true);
    expect(st.status).toBe("unconfigured");
    expect(st.live.solar_w).toBe(0);
  });
});

describe("fillMonthDays", () => {
  it("fills only empty days and recomputes totals", () => {
    const m = {
      year: 2026,
      month: 10,
      total_wh: 3000,
      best_day: { day: 1, produced_wh: 3000 },
      days: [
        { day: 1, produced_wh: 3000, not_installed: false },
        { day: 2, produced_wh: 0, not_installed: false },
        { day: 3, produced_wh: null, not_installed: false },
      ],
    };
    expect(fillMonthDays(m, new Map([[1, 9], [2, 5000], [3, 100]]))).toBe(true);
    expect(m.days.map((d) => d.produced_wh)).toEqual([3000, 5000, 100]);
    expect(m.total_wh).toBe(8100);
    expect(m.best_day).toEqual({ day: 2, produced_wh: 5000 });
  });
  it("replaces a cloud value when a complete local day is available", () => {
    const m = { year: 2026, month: 10, total_wh: 3000, best_day: { day: 1, produced_wh: 3000 }, days: [{ day: 1, produced_wh: 3000, not_installed: false }] };
    expect(fillMonthDays(m, new Map([[1, 5000]]), true)).toBe(true);
    expect(m.total_wh).toBe(5000);
    expect(m.best_day?.produced_wh).toBe(5000);
    expect(fillMonthDays(m, new Map([[1, 0]]), true)).toBe(true);
    expect(m.total_wh).toBe(0);
  });
});
