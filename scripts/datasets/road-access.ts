import { SNAP_RADIUS_M, type Coordinate } from '../../src/lib/osrm-client.ts';

export interface RoutablePlace extends Coordinate {
  code: string;
}

export interface RoadAccess {
  failures: string[];
  dataVersion: string | null;
}

type Reach = { leaves: boolean; arrives: boolean } | 'no-road';

// osrm-routed refuses a table of more than 100 coordinates unless started with --max-table-size.
const BATCH = 99;
const TIMEOUT_MS = 30_000;

/**
 * Routes every place to and from one anchor on the national network, snapping
 * as the route endpoint does, so a place that passes is one that endpoint can route.
 */
export async function checkRoadAccess(
  osrmUrl: string,
  places: RoutablePlace[],
  anchor: Coordinate,
): Promise<RoadAccess> {
  const versions: string[] = [];
  const stranded: string[] = [];
  const noRoad: string[] = [];
  try {
    await checkAnchor(osrmUrl, anchor);
    for (let i = 0; i < places.length; i += BATCH) {
      const batch = places.slice(i, i + BATCH);
      const verdicts = await reach(osrmUrl, batch, anchor, versions);
      batch.forEach((place, j) => {
        const verdict = verdicts[j];
        if (verdict === 'no-road') noRoad.push(place.code);
        else if (verdict !== undefined && !(verdict.leaves && verdict.arrives)) {
          stranded.push(`${place.code} (${direction(verdict)})`);
        }
      });
    }
  } catch (err) {
    return unchecked(err instanceof Error ? err.message : String(err));
  }

  const failures: string[] = [];
  if (stranded.length > 0) {
    failures.push(
      `places with no road route to or from the national network: ${stranded.join(', ')}`,
    );
  }
  if (noRoad.length > 0) {
    failures.push(`places with no road within ${SNAP_RADIUS_M} m: ${noRoad.join(', ')}`);
  }
  const distinct = [...new Set(versions)];
  if (distinct.length > 1) {
    failures.push(`routing data changed during the check: ${distinct.join(', ')}`);
  }
  return { failures, dataVersion: versions[0] ?? null };
}

function unchecked(reason: string): RoadAccess {
  return { failures: [`road access could not be checked: ${reason}`], dataVersion: null };
}

/** Checked first: a NoSegment names the failing coordinate only in its free-text message. */
async function checkAnchor(osrmUrl: string, anchor: Coordinate): Promise<void> {
  const { res, body } = await get<{ code?: string; waypoints?: { distance: number }[] }>(
    `${osrmUrl}/nearest/v1/driving/${anchor.lng},${anchor.lat}?number=1`,
  );
  const distance = body.waypoints?.[0]?.distance;
  if (!res.ok || body.code !== 'Ok' || distance === undefined) {
    throw new Error(`OSRM answered ${res.status} ${body.code ?? ''}`.trim());
  }
  if (distance > SNAP_RADIUS_M) throw new Error(`the anchor has no road within ${SNAP_RADIUS_M} m`);
}

async function get<T>(url: string): Promise<{ res: Response; body: T }> {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  try {
    return { res, body: (await res.json()) as T };
  } catch {
    throw new Error(`OSRM answered ${res.status} with a body that is not JSON`);
  }
}

function direction(verdict: { leaves: boolean; arrives: boolean }): string {
  if (!verdict.leaves && !verdict.arrives) return 'both ways';
  return verdict.leaves ? 'cannot be reached' : 'cannot be left';
}

/** One table request each way; a place with no road nearby fails the whole request, so it is retried alone. */
async function reach(
  osrmUrl: string,
  batch: RoutablePlace[],
  anchor: Coordinate,
  versions: string[],
): Promise<Reach[]> {
  const out = await table(osrmUrl, batch, anchor, 'out', versions);
  const back = out === 'no-segment' ? out : await table(osrmUrl, batch, anchor, 'in', versions);
  if (out !== 'no-segment' && back !== 'no-segment') {
    return batch.map((_, i) => ({ leaves: out[i] === true, arrives: back[i] === true }));
  }
  if (batch.length === 1) return ['no-road'];

  const verdicts: Reach[] = [];
  for (const place of batch) verdicts.push(...(await reach(osrmUrl, [place], anchor, versions)));
  return verdicts;
}

async function table(
  osrmUrl: string,
  batch: RoutablePlace[],
  anchor: Coordinate,
  way: 'out' | 'in',
  versions: string[],
): Promise<boolean[] | 'no-segment'> {
  const coordinates = [...batch, anchor].map((c) => `${c.lng},${c.lat}`).join(';');
  const places = batch.map((_, i) => i).join(';');
  const pair =
    way === 'out'
      ? `sources=${places}&destinations=${batch.length}`
      : `sources=${batch.length}&destinations=${places}`;
  const radiuses = Array.from({ length: batch.length + 1 }, () => SNAP_RADIUS_M).join(';');

  const { res, body } = await get<{
    code?: string;
    durations?: (number | null)[][];
    data_version?: string;
  }>(`${osrmUrl}/table/v1/driving/${coordinates}?${pair}&radiuses=${radiuses}`);

  if (body.code === 'NoSegment') return 'no-segment';
  const durations = body.durations;
  if (!res.ok || body.code !== 'Ok' || durations === undefined) {
    throw new Error(`OSRM answered ${res.status} ${body.code ?? ''}`.trim());
  }
  if (body.data_version !== undefined) versions.push(body.data_version);
  return batch.map((_, i) => (way === 'out' ? durations[i]?.[0] : durations[0]?.[i]) != null);
}
