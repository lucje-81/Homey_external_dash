// Homey Energy for the dashboard's energy widget (frontend/js/widgets/energy-home.js): the live report (with the
// batteries' power, which it lacks), the day / week / month / year reports, the periods Homey has, and its currency.
// Read only; through this server's token (homey.energy.readonly).

'use strict';

function createEnergy({ homeyGet, send, log }) {
  let devices = null;
  let devicesAt = 0;

  // the batteries' power now (positive: charging), from their devices; the list is read at most every 15 s
  async function batteryPower() {
    if (!devices || Date.now() - devicesAt > 15_000) {
      devices = await homeyGet('/api/manager/devices/device/').catch(() => devices);
      devicesAt = Date.now();
    }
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
        return send(res, 200, { ...live, batteryW: await batteryPower().catch(() => null) });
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
