'use strict';

const { fetchJsonCached } = require('./fetchUtil');

const ARSO_BASE = 'https://vreme.arso.gov.si/api/1.0/location/';

/**
 * Poišče prvo obstoječo vrednost med več možnimi ključi.
 * ARSO javno ne objavlja formalne sheme JSON odgovora, zato ob spremembah
 * imen polj raje poskusimo več znanih variant, kot da bi podatki tiho izginili.
 */
function pick(obj, keys) {
  if (!obj) return undefined;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== '') {
      return obj[key];
    }
  }
  return undefined;
}

function toNumber(v) {
  if (v === undefined || v === null) return null;
  const n = typeof v === 'string' ? parseFloat(v.replace(',', '.')) : v;
  return Number.isFinite(n) ? n : null;
}

/**
 * Poišče v odgovoru seznam dnevnih napovedi ne glede na natančno obliko
 * ovojnice (GeoJSON FeatureCollection z eno lokacijo ali navaden objekt).
 */
function extractDays(data) {
  if (!data) return [];
  // Dejanska oblika (potrjena 2026-09-10): { forecast3h: { features: [ { properties: { days: [...] } } ] } }
  const featureList =
    (data.forecast3h && Array.isArray(data.forecast3h.features) && data.forecast3h.features) ||
    (data.forecast1h && Array.isArray(data.forecast1h.features) && data.forecast1h.features) ||
    (Array.isArray(data.features) && data.features) ||
    (Array.isArray(data) && data) ||
    null;
  const feature = (featureList && featureList[0]) || data;
  const props = feature.properties || feature;
  const days = props.days || [];
  return Array.isArray(days) ? days : [];
}

function normalizeTimelineEntry(entry) {
  const t = toNumber(pick(entry, ['t', 'T', 'temp', 'temperature']));
  const rh = toNumber(pick(entry, ['rh', 'RH', 'humidity']));
  const windDir = pick(entry, ['dd_shortText', 'dd_decodeText', 'dd', 'wind_dir', 'windDirection']);
  const windDirDeg = toNumber(pick(entry, ['dd_deg', 'dd_val', 'wind_dir_deg', 'windDirectionDeg']));
  const windSpeed = toNumber(pick(entry, ['ff_val', 'ff', 'wind_speed', 'windSpeed']));
  const windGust = toNumber(pick(entry, ['ffmax_val', 'ffmax', 'gust', 'wind_gust', 'windGust']));
  const clouds = pick(entry, ['clouds_shortText', 'clouds_decodeText', 'cloudsIcon', 'clouds']);
  const cloudBaseArso = pick(entry, ['cloudBase_shortText']);
  const precip = toNumber(pick(entry, ['tp_acc', 'tp', 'precip', 'precipitation']));
  const pressure = toNumber(pick(entry, ['msl', 'pressure']));
  const validTime = pick(entry, ['valid', 'validDate', 'dateISO', 'date']);

  return {
    time: validTime || null,
    temperatureC: t,
    relativeHumidity: rh,
    windDirection: windDir || null,
    windDirectionDeg: windDirDeg,
    windSpeedKmh: windSpeed,
    windGustKmh: windGust,
    cloudCover: clouds || null,
    cloudBaseArsoText: cloudBaseArso || null,
    precipitationMm: precip,
    pressureHpa: pressure,
  };
}

/**
 * Dnevni povzetek ARSO (forecast24h): to so NATANKO tiste vrednosti, ki jih
 * ARSO prikaže v dnevnem pregledu na vreme.arso.gov.si/napoved/<kraj>/graf
 * (najnižja/najvišja dnevna temperatura tnsyn/txsyn, veter, vlaga).
 * Dnevnih min/maks NE računamo iz 3-urnih točk (00, 03, ... 21h), ker te
 * zgrešijo dejanski jutranji minimum in popoldanski maksimum - zato so se
 * številke prej razlikovale od ARSO.
 */
function extractDaily(data) {
  const byDate = {};
  const features = data && data.forecast24h && Array.isArray(data.forecast24h.features)
    ? data.forecast24h.features
    : [];
  const props = features[0] && features[0].properties;
  const days = (props && Array.isArray(props.days)) ? props.days : [];
  for (const day of days) {
    const entry = Array.isArray(day.timeline) && day.timeline[0];
    if (!day.date || !entry) continue;
    byDate[day.date] = {
      tMinC: toNumber(entry.tnsyn),
      tMaxC: toNumber(entry.txsyn),
      windSpeedKmh: toNumber(entry.ff_val),
      windDirection: entry.dd_shortText || null,
      windText: entry.ff_shortText || null,
      relativeHumidity: toNumber(entry.rh),
      cloudCover: entry.clouds_shortText || null,
      weatherText: entry.clouds_shortText_wwsyn_shortText || null,
      precipitationMm: toNumber(entry.tp_24h_acc),
    };
  }
  return byDate;
}

/**
 * Pridobi napoved za poimenovano ARSO lokacijo (npr. "Bovec", "Ajdovščina").
 * Imena krajev v URL-ju kodiramo, presledki postanejo "+".
 */
async function fetchArsoForecast(locationName) {
  const url = `${ARSO_BASE}?location=${encodeURIComponent(locationName)}`;
  const result = await fetchJsonCached(url, { ttlMs: 10 * 60 * 1000, timeoutMs: 8000 });

  const rawDays = extractDays(result.data);
  const dailyByDate = extractDaily(result.data);
  const days3h = rawDays
    .map((day) => {
      const timeline = Array.isArray(day.timeline)
        ? day.timeline
        : Array.isArray(day.entries)
        ? day.entries
        : [];
      return {
        date: day.date || day.day || null,
        sunrise: day.sunrise || null,
        sunset: day.sunset || null,
        timeline: timeline.map(normalizeTimelineEntry),
      };
    })
    .filter((d) => d.date && d.timeline.length > 0);

  // Združi 3-urno napoved (za termiko/XC oceno) z dnevnim ARSO povzetkom
  // (za prikaz temperature, vetra in vlage) - dnevi, ki jih ARSO pokriva le
  // z dnevno napovedjo (dlje kot ~6 dni), dobijo prazen timeline.
  const byDate = new Map(days3h.map((d) => [d.date, d]));
  for (const date of Object.keys(dailyByDate)) {
    if (!byDate.has(date)) byDate.set(date, { date, sunrise: null, sunset: null, timeline: [] });
  }
  const days = [...byDate.values()]
    .map((d) => ({ ...d, daily: dailyByDate[d.date] || null }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  return {
    ok: days.length > 0,
    source: 'ARSO (vreme.arso.gov.si)',
    sourceUrl: url,
    locationName,
    days,
    fromCache: result.fromCache,
  };
}

module.exports = { fetchArsoForecast, extractDaily };
