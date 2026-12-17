// Homey Energy for the dashboard's energy widget (frontend/js/widgets/energy-home.js): the live report (with the
// batteries' power, which it lacks), the day / week / month / year reports, the periods Homey has, and its currency.
// Read only; through this server's token (homey.energy.readonly).

'use strict';

function createEnergy({ homeyGet, send, log }) {
  let devices = null;
  let devicesAt = 0;

  // Gas now: Homey has no live gas, the meter only a reading (a digital meter sends it every few minutes). The server
  // notes the reading every minute and turns its rise over the last quarter of an hour into m³ per hour.
  const gasSamples = []; // { t, v }, at most two hours
  function noteGas() {
    let v = null;
    for (const d of Object.values(devices ?? {})) {
      const reading = d.capabilitiesObj?.meter_gas?.value;
      if (typeof reading === 'number') v = (v ?? 0) + reading;
    }
    if (v == null) return;
    const now = Date.now();
    gasSamples.push({ t: now, v });
    while (gasSamples.length && now - gasSamples[0].t > 2 * 3600_000) gasSamples.shift();
  }
  function gasRate() {
    const last = gasSamples[gasSamples.length - 1];
    if (!last) return null;
    const from = gasSamples.find((s) => last.t - s.t <= 15 * 60_000);
    if (!from || last.t - from.t < 8 * 60_000) return null; // too soon after a start
    return Math.max(0, (last.v - from.v) / ((last.t - from.t) / 3600_000));
  }
  async function readDevices() {
    devices = await homeyGet('/api/manager/devices/device/').catch(() => devices);
    devicesAt = Date.now();
    noteGas();
  }
  const sampler = setInterval(() => { if (Date.now() - devicesAt > 50_000) readDevices(); }, 60_000);
  sampler.unref?.();
  readDevices();

  // the batteries' power now (positive: charging), from their devices; the list is read at most every 15 s
  async function batteryPower() {
    if (!devices || Date.now() - devicesAt > 15_000) await readDevices();
    let sum = null;
    for (const d of Object.values(devices ?? {})) {
      const battery = /battery/i.test(String(d.virtualClass || d.class || '')) || d.energyObj?.homeBattery === true;
      const power = d.capabilitiesObj?.measure_power?.value;
      if (battery && typeof power === 'number') sum = (sum ?? 0) + power;
    }
    return sum;
  }

  const DATE = /^\d{4}-\d{2}-\d{2}$/;
  const WEEK = /^\d{4}-W\d{2}$/;
  const MONTH = /^\d{4}-\d{2}$/;
  const YEAR = /^\d{4}$/;

  async function handleLocal(req, res, pathname, query) {
    try {
      if (pathname === '/local/energy/live') {
        const zone = query.get('zone');
        const live = await homeyGet(`/api/manager/energy/live${zone && /^[\w-]{1,64}$/.test(zone) ? `?zone=${zone}` : ''}`);
        const batteryW = await batteryPower().catch(() => null);
        return send(res, 200, { ...live, batteryW, gasM3h: zone ? null : gasRate() });
      }
      if (pathname === '/local/energy/report') {
        const period = query.get('period');
        const at = String(query.get('at') || '');
        const ask = {
          day: DATE.test(at) && `/api/manager/energy/report/day?date=${at}`,
          week: WEEK.test(at) && `/api/manager/energy/report/week?isoWeek=${at}`,
          month: MONTH.test(at) && `/api/manager/energy/report/month?yearMonth=${at}`,
          year: YEAR.test(at) && `/api/manager/energy/report/year?year=${at}`,
        }[period];
        if (!ask) return send(res, 400, { error: 'Onbekende periode' });
        const report = await homeyGet(ask);
        // the curves of a day are not used here
        if (report?.electricity) {
          delete report.electricity.generatedMeasurePower;
          delete report.electricity.cumulativeMeasurePower;
          delete report.electricity.solarForecastMeasurePower;
        }
        return send(res, 200, report ?? {});
      }
      if (pathname === '/local/energy/info') {
        const [available, currency] = await Promise.all([
          homeyGet('/api/manager/energy/reports/available').catch(() => null),
          homeyGet('/api/manager/energy/currency').catch(() => null),
        ]);
        return send(res, 200, { available, currency });
      }
      return send(res, 404, { error: 'Not found' });
    } catch (error) {
      log(`Energie: ${error.message}`);
      return send(res, 502, { error: error.message });
    }
  }

  return { handleLocal };
}

module.exports = { createEnergy };
