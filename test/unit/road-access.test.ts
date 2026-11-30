import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { checkRoadAccess, type RoutablePlace } from '../../scripts/datasets/road-access.ts';

type Reach = 'both' | 'outbound-only' | 'inbound-only' | 'isolated' | 'no-road';

/**
 * Answers OSRM table requests from a per-coordinate verdict, so each case states
 * what the engine would find without depending on one region's map.
 */
class TableStub {
  readonly paths: string[] = [];
  reach = new Map<string, Reach>();
  versions: string[] = [];
  down = false;
  gatewayError = false;
  #server: Server | undefined;

  async start(): Promise<string> {
    this.#server = createServer((req, res) => {
      const path = req.url ?? '';
      this.paths.push(path);
      if (this.down) {
        req.socket.destroy();
        return;
      }
      if (this.gatewayError) {
        res.writeHead(502, { 'content-type': 'text/html' });
        res.end('<html><body>502 Bad Gateway</body></html>');
        return;
      }
      const { status, body } = this.#answer(new URL(path, 'http://stub'));
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => this.#server?.listen(0, '127.0.0.1', resolve));
    const { port } = this.#server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    this.#server?.closeAllConnections();
    await new Promise((resolve) => this.#server?.close(resolve));
  }

  #answer(url: URL): { status: number; body: unknown } {
    if (url.pathname.startsWith('/nearest/')) {
      const coord = url.pathname.replace('/nearest/v1/driving/', '');
      const distance = this.reach.get(coord) === 'no-road' ? 5_000 : 0;
      return { status: 200, body: { code: 'Ok', waypoints: [{ distance }] } };
    }
    const coords = url.pathname.replace('/table/v1/driving/', '').split(';');
    const index = coords.findIndex((c) => this.reach.get(c) === 'no-road');
    if (index >= 0) {
      return {
        status: 400,
        body: {
          code: 'NoSegment',
          message: `Could not find a matching segment for coordinate ${index}`,
        },
      };
    }
    const list = (name: string) => (url.searchParams.get(name) ?? '').split(';').map(Number);
    const sources = list('sources');
    const destinations = list('destinations');
    const leaves = (c: string) => ['both', 'outbound-only', undefined].includes(this.reach.get(c));
    const arrives = (c: string) => ['both', 'inbound-only', undefined].includes(this.reach.get(c));
    const durations = sources.map((s) =>
      destinations.map((d) => {
        const from = coords[s] as string;
        const to = coords[d] as string;
        return leaves(from) && arrives(to) ? 600 : null;
      }),
    );
    const dataVersion = this.versions.shift() ?? 'osm-2026-11-16';
    return { status: 200, body: { code: 'Ok', durations, data_version: dataVersion } };
  }
}

const ANCHOR = { lat: 39.92077, lng: 32.85411 };

function place(code: string, lat: number, lng: number): RoutablePlace {
  return { code, lat, lng };
}

const terminal = place('airport:LTFM', 41.25926, 28.74266);
const airside = place('airport:LTXX', 41.27487, 28.73214);
const pier = place('port:n1', 40.0, 30.0);

let stub: TableStub;
let osrmUrl: string;

beforeAll(async () => {
  stub = new TableStub();
  osrmUrl = await stub.start();
});

afterAll(async () => {
  await stub?.stop();
});

beforeEach(() => {
  stub.paths.length = 0;
  stub.reach = new Map();
  stub.versions = [];
  stub.down = false;
  stub.gatewayError = false;
});

describe('checkRoadAccess', () => {
  it('passes places routable to and from the anchor, snapping as the route endpoint does', async () => {
    const result = await checkRoadAccess(osrmUrl, [terminal, pier], ANCHOR);

    expect(result).toEqual({ failures: [], dataVersion: 'osm-2026-11-16' });
    expect(stub.paths).toEqual([
      '/nearest/v1/driving/32.85411,39.92077?number=1',
      '/table/v1/driving/28.74266,41.25926;30,40;32.85411,39.92077' +
        '?sources=0;1&destinations=2&radiuses=1000;1000;1000',
      '/table/v1/driving/28.74266,41.25926;30,40;32.85411,39.92077' +
        '?sources=2&destinations=0;1&radiuses=1000;1000;1000',
    ]);
  });

  it('names a place on a road network of its own', async () => {
    stub.reach.set('28.73214,41.27487', 'isolated');

    const { failures } = await checkRoadAccess(osrmUrl, [terminal, airside], ANCHOR);

    expect(failures).toEqual([
      'places with no road route to or from the national network: airport:LTXX (both ways)',
    ]);
  });

  it('names the direction for a place that can only be left or only be reached', async () => {
    stub.reach.set('28.73214,41.27487', 'outbound-only');
    stub.reach.set('30,40', 'inbound-only');

    const { failures } = await checkRoadAccess(osrmUrl, [airside, pier], ANCHOR);

    expect(failures).toEqual([
      'places with no road route to or from the national network: ' +
        'airport:LTXX (cannot be reached), port:n1 (cannot be left)',
    ]);
  });

  it('names a place with no road within the snapping radius and still checks the rest', async () => {
    stub.reach.set('30,40', 'no-road');
    stub.reach.set('28.73214,41.27487', 'isolated');

    const { failures } = await checkRoadAccess(osrmUrl, [terminal, airside, pier], ANCHOR);

    expect(failures).toEqual([
      'places with no road route to or from the national network: airport:LTXX (both ways)',
      'places with no road within 1000 m: port:n1',
    ]);
  });

  it('keeps each request within the table size osrm-routed accepts by default', async () => {
    const many = Array.from({ length: 150 }, (_, i) => place(`station:n${i}`, 40, 30 + i / 1000));

    const { failures } = await checkRoadAccess(osrmUrl, many, ANCHOR);

    expect(failures).toEqual([]);
    expect(stub.paths.filter((p) => p.startsWith('/table/'))).toHaveLength(4);
    for (const path of stub.paths) {
      const coordinates = new URL(path, 'http://stub').pathname.split(';').length;
      expect(coordinates).toBeLessThanOrEqual(100);
    }
  });

  it('blames the anchor, not every place, when the anchor has no road nearby', async () => {
    stub.reach.set('32.85411,39.92077', 'no-road');

    const result = await checkRoadAccess(osrmUrl, [terminal, pier], ANCHOR);

    expect(result).toEqual({
      failures: ['road access could not be checked: the anchor has no road within 1000 m'],
      dataVersion: null,
    });
  });

  it('refuses a check that ran against two versions of the routing data', async () => {
    stub.versions = ['osm-2026-11-16', 'osm-2026-11-23'];

    const { failures } = await checkRoadAccess(osrmUrl, [terminal], ANCHOR);

    expect(failures).toEqual([
      'routing data changed during the check: osm-2026-11-16, osm-2026-11-23',
    ]);
  });

  it('names the HTTP status when a proxy answers in place of OSRM', async () => {
    stub.gatewayError = true;

    const { failures } = await checkRoadAccess(osrmUrl, [terminal], ANCHOR);

    expect(failures).toEqual([
      'road access could not be checked: OSRM answered 502 with a body that is not JSON',
    ]);
  });

  it('blocks the release when routing does not answer', async () => {
    stub.down = true;

    const { failures } = await checkRoadAccess(osrmUrl, [terminal], ANCHOR);

    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/^road access could not be checked: /);
  });
});

describe.skipIf(!process.env.OSRM_URL)('checkRoadAccess against OSRM', () => {
  const casino = { lat: 43.7393, lng: 7.4284 };

  it('passes a street and names a point out at sea', async () => {
    const stadium = place('station:stadium', 43.7276, 7.4156);
    const openSea = place('port:sea', 43.6, 7.5);

    const { failures, dataVersion } = await checkRoadAccess(
      process.env.OSRM_URL as string,
      [stadium, openSea],
      casino,
    );

    expect(failures).toEqual(['places with no road within 1000 m: port:sea']);
    expect(dataVersion).toMatch(/^osm-\d{4}-\d{2}-\d{2}$/);
  });
});
