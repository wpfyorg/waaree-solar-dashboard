import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Exercise the actual dashboard status logic without a browser dependency.
const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const local = html.slice(html.indexOf('function localLive()'), html.indexOf('// ---- outages'));
const status = html.slice(html.indexOf('function renderSystem(isNight)'), html.indexOf('  // Only the few facts worth knowing'));
const evaluate = new Function('state', 'diag', 'esc', `${local}\n${status}\nreturn {statusTitle, statusDetail, statusClass}; }\nreturn renderSystem(false);`);
function view(source, ageSeconds, deviceStatus, alarms = []) {
  return evaluate({ live: { source, updated_at: new Date(Date.now() - ageSeconds * 1000).toISOString() }, devices: [{ status: deviceStatus }], alarms, plant: {} }, null, s => s);
}

describe('system status source priority', () => {
  it('uses a fresh local reading over an offline cloud status', () => expect(view('stick', 120, 3).statusTitle).toBe('Inverter online'));
  it('does not treat stale local data as live', () => expect(view('stick', 1000, 3).statusTitle).toBe('Inverter offline'));
  it('uses WAAREE status when the live source is WAAREE', () => expect(view('waaree', 10, 3).statusTitle).toBe('Inverter offline'));
  it('keeps cloud alarm reports visible with fresh local data', () => expect(view('stick', 120, 3, [{}]).statusTitle).toBe('WAAREE reports 1 alarm today'));
});
