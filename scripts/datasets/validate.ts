import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type pg from 'pg';
import type { ReleaseSummary } from './gate.ts';
import type { AccessPoint, MovedPoint } from './import.ts';
import type { RoutablePlace } from './road-access.ts';
import ports from './ports.json' with { type: 'json' };

export const ADMIN = 'tr-admin';
export const PLACES = 'tr-places';

// Further than this from the source point, an access point more likely names the wrong place.
const MAX_ACCESS_DISTANCE_M = 3_000;

export async function summarize(client: pg.Client): Promise<ReleaseSummary> {
  const provinces = await client.query<{ code: string; iso3166_2: string }>(
    'SELECT code, iso3166_2 FROM reference.provinces ORDER BY code',
  );
  const districts = await client.query<{ code: string; province_code: string; area_m2: number }>(
    `SELECT code, province_code, round(ST_Area(geom::geography))::float8 AS area_m2
       FROM reference.districts ORDER BY code`,
  );
  const places = await client.query<{ code: string; type: string; iata: string | null }>(
    'SELECT code, type, iata FROM reference.places ORDER BY code',
  );
  return { provinces: provinces.rows, districts: districts.rows, places: places.rows };
}

/** The checks that need the geometries themselves rather than the summary. */
export async function checkGeometry(client: pg.Client): Promise<string[]> {
  const failures: string[] = [];

  const invalid = await client.query<{ code: string }>(
    `SELECT code FROM reference.districts WHERE NOT ST_IsValid(geom)
     UNION ALL SELECT code FROM reference.provinces WHERE NOT ST_IsValid(geom) ORDER BY 1`,
  );
  if (invalid.rows.length > 0) {
    failures.push(`invalid geometry: ${invalid.rows.map((r) => r.code).join(', ')}`);
  }

  const edges = await client.query<{ code: string }>(
    `SELECT code FROM (
       SELECT code, ST_CoverageInvalidEdges(geom) OVER () AS edge FROM reference.districts
     ) e WHERE edge IS NOT NULL ORDER BY code`,
  );
  if (edges.rows.length > 0) {
    failures.push(
      `districts not forming a clean coverage: ${edges.rows.map((r) => r.code).join(', ')}`,
    );
  }

  // OurAirports records the region independently, so a disagreement means one source is wrong.
  const misplaced = await client.query<{ code: string }>(
    `SELECT p.code FROM reference.places p JOIN reference.airports a ON p.code = 'airport:' || a.ident
      WHERE a.iso_region IS DISTINCT FROM 'TR-' || p.province_code ORDER BY p.code`,
  );
  if (misplaced.rows.length > 0) {
    failures.push(
      `airports whose region disagrees: ${misplaced.rows.map((r) => r.code).join(', ')}`,
    );
  }

  // A scheduled airport is in Turkey by definition; one outside every province was mis-geocoded.
  const unplaced = await client.query<{ ident: string }>(
    `SELECT ident FROM reference.airports a
      WHERE NOT EXISTS (SELECT FROM reference.places p WHERE p.code = 'airport:' || a.ident)
      ORDER BY ident`,
  );
  if (unplaced.rows.length > 0) {
    failures.push(
      `airports outside every province: ${unplaced.rows.map((r) => r.ident).join(', ')}`,
    );
  }

  const found = await client.query<{ id: string }>(
    `SELECT left(osm_type, 1) || osm_id AS id FROM reference.osm_places WHERE type = 'port'`,
  );
  const present = new Set(found.rows.map((r) => r.id));
  const gone = ports.map((p) => p.osm).filter((id) => !present.has(id));
  if (gone.length > 0) failures.push(`ports.json ids no longer in the extract: ${gone.join(', ')}`);

  return failures;
}

/**
 * OurAirports places an airport at its reference point on the airfield, so
 * every airport needs a curated road access point.
 */
export async function checkAccessPoints(
  client: pg.ClientBase,
  points: AccessPoint[],
  moved: MovedPoint[],
): Promise<string[]> {
  const failures: string[] = [];

  const codes = points.map((p) => p.code);
  const repeated = [...new Set(codes.filter((code, i) => codes.indexOf(code) !== i))];
  if (repeated.length > 0) {
    failures.push(`access points listed more than once: ${repeated.join(', ')}`);
  }

  const missing = await client.query<{ code: string }>(
    `SELECT 'airport:' || ident AS code FROM reference.airports
      WHERE NOT ('airport:' || ident = ANY($1::text[])) ORDER BY ident`,
    [codes],
  );
  if (missing.rows.length > 0) {
    failures.push(
      `airports without an access point: ${missing.rows.map((r) => r.code).join(', ')}`,
    );
  }

  const applied = new Set(moved.map((m) => m.code));
  const stale = points.filter((p) => !applied.has(p.code)).map((p) => p.code);
  if (stale.length > 0) failures.push(`access points matching no place: ${stale.join(', ')}`);

  const far = moved
    .filter((m) => m.moved_m > MAX_ACCESS_DISTANCE_M)
    .map((m) => `${m.code} (${(m.moved_m / 1000).toFixed(1)} km)`);
  if (far.length > 0) {
    failures.push(
      `access points more than ${MAX_ACCESS_DISTANCE_M / 1000} km from their source point: ${far.join(', ')}`,
    );
  }
  return failures;
}

/** Each place as it is published, rounded the same way, for the road access check. */
export async function placesForRouting(client: pg.ClientBase): Promise<RoutablePlace[]> {
  const { rows } = await client.query<RoutablePlace>(
    `SELECT code, round(ST_Y(geom)::numeric, 5)::float8 AS lat,
            round(ST_X(geom)::numeric, 5)::float8 AS lng
       FROM reference.places ORDER BY code`,
  );
  return rows;
}

/** The summaries the latest published versions were gated on, or null before the first release. */
export async function previousSummary(root: string): Promise<ReleaseSummary | null> {
  const admin = await latestSummary(root, ADMIN);
  const places = await latestSummary(root, PLACES);
  if (admin === null && places === null) return null;
  return {
    provinces: admin?.provinces ?? [],
    districts: admin?.districts ?? [],
    places: places?.places ?? [],
  };
}

async function latestSummary(root: string, name: string): Promise<Partial<ReleaseSummary> | null> {
  const index = await readJson<{ latest: string }>(join(root, name, 'index.json'));
  if (index === null) return null;
  const summary = await readJson<Partial<ReleaseSummary>>(
    join(root, name, index.latest, 'summary.json'),
  );
  // Treating a published release as absent would let the next one skip the comparison.
  if (summary === null)
    throw new Error(`${name} ${index.latest} has no summary.json to gate against`);
  return summary;
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return null;
    throw err;
  }
}
