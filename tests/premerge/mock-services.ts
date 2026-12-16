/**
 * Synthetic external services for the pre-merge test run (docs/PRE-MERGE-TEST-PLAN.md).
 *
 *   npx tsx tests/premerge/mock-services.ts [port]      (default 19099)
 *
 * - GET  /calendar.ics              iCalendar feed with events relative to "now"
 * - GET  /api/states/:entityId      Home Assistant state (Bearer MOCK_HA_TOKEN)
 * - POST /_set/:entityId            body { "state": "..." } changes an entity, to test refresh
 *
 * It binds to 0.0.0.0 so the backend container can reach it through the Docker
 * network gateway. Run it only on a workstation you control.
 */
import { createServer } from 'node:http';

export const MOCK_HA_TOKEN = 'pm-mock-token';
const port = Number(process.argv[2] ?? 19099);

interface Entity {
  state: string;
  attributes: Record<string, unknown>;
}

const entities = new Map<string, Entity>([
  [
    'sensor.living_temp',
    {
      state: '21.4',
      attributes: {
        friendly_name: 'Living room temperature',
        unit_of_measurement: '°C',
        device_class: 'temperature',
      },
    },
  ],
  [
    'sensor.outdoor_humidity',
    {
      state: '63',
      attributes: {
        friendly_name: 'Outdoor humidity',
        unit_of_measurement: '%',
        device_class: 'humidity',
      },
    },
  ],
  [
    'sensor.power_now',
    {
      state: '1.23',
      attributes: { friendly_name: 'Power now', unit_of_measurement: 'kW', device_class: 'power' },
    },
  ],
  [
    'binary_sensor.front_door',
    { state: 'off', attributes: { friendly_name: 'Front door', device_class: 'door' } },
  ],
  ['light.kitchen', { state: 'on', attributes: { friendly_name: 'Kitchen light' } }],
  ['sensor.unavailable_one', { state: 'unavailable', attributes: { friendly_name: 'Offline' } }],
]);

const pad = (n: number): string => String(n).padStart(2, '0');
const icsDate = (d: Date): string =>
  `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00Z`;

function buildIcs(): string {
  const now = Date.now();
  const events: Array<[string, number, number, string?]> = [
    ['Team stand-up', 2, 0.5, 'Meeting room'],
    ['Dentist', 26, 1, 'Via Roma 10, Lucca'],
    ['Long event, with a really long title that should wrap or truncate cleanly', 50, 2],
    ['Lunch', 52, 1.5, 'Trattoria'],
    ['Weekend trip', 24 * 4, 48],
    ['Evento di prova àèìòù', 24 * 6, 1],
  ];
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//pm-mock//EN'];
  events.forEach(([title, startH, durH, loc], i) => {
    const start = new Date(now + startH * 3_600_000);
    const end = new Date(start.getTime() + durH * 3_600_000);
    lines.push(
      'BEGIN:VEVENT',
      `UID:pm-mock-${i}@example.test`,
      `DTSTAMP:${icsDate(new Date(now))}`,
      `DTSTART:${icsDate(start)}`,
      `DTEND:${icsDate(end)}`,
      `SUMMARY:${title}`,
      ...(loc ? [`LOCATION:${loc}`] : []),
      'END:VEVENT',
    );
  });
  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const send = (code: number, body: string, type = 'application/json'): void => {
    res.writeHead(code, { 'Content-Type': type });
    res.end(body);
  };
  if (req.method === 'GET' && url.pathname === '/calendar.ics') {
    return send(200, buildIcs(), 'text/calendar');
  }
  if (req.method === 'GET' && url.pathname === '/api/') {
    if (req.headers.authorization !== `Bearer ${MOCK_HA_TOKEN}`) {
      return send(401, '{"message":"401: Unauthorized"}');
    }
    return send(200, '{"message":"API running."}');
  }
  const get = /^\/api\/states\/(.+)$/.exec(url.pathname);
  if (req.method === 'GET' && get) {
    if (req.headers.authorization !== `Bearer ${MOCK_HA_TOKEN}`) {
      return send(401, '{"message":"401: Unauthorized"}');
    }
    const id = decodeURIComponent(get[1] ?? '');
    const e = entities.get(id);
    if (!e) return send(404, '{"message":"Entity not found."}');
    return send(
      200,
      JSON.stringify({ entity_id: id, ...e, last_changed: new Date().toISOString() }),
    );
  }
  const set = /^\/_set\/(.+)$/.exec(url.pathname);
  if (req.method === 'POST' && set) {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const id = decodeURIComponent(set[1] ?? '');
      const e = entities.get(id);
      if (!e) return send(404, '{}');
      e.state = String((JSON.parse(raw || '{}') as { state?: unknown }).state ?? e.state);
      send(200, JSON.stringify(e));
    });
    return;
  }
  send(404, '{}');
}).listen(port, '0.0.0.0', () => {
  console.log(`pm mock services listening on :${port}`);
});
