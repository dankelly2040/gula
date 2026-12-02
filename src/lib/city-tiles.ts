import {
  CITY_ZOOM,
  joinCity,
  readTile,
  tilesFor,
  type City,
  type CityTiles,
  type TileId,
} from '../features/city';
import type { Bounds } from '../features/grid';

// Where the city comes from: OpenFreeMap's public tiles, which are
// OpenStreetMap data in the OpenMapTiles schema. The service is free, needs
// no key and has no request limit, and it requires the credit below wherever
// the data is shown. A request carries only a tile number (an area several
// kilometres across), never a position. Tiles are served with a long cache
// life, so the system's own HTTP cache keeps them between launches.

export const CITY_CREDIT = '© OpenStreetMap · OpenMapTiles · OpenFreeMap';

const TILE_INDEX = 'https://tiles.openfreemap.org/planet';

// The index names the current tile set, which changes about once a week.
let template: Promise<string> | null = null;

function tileTemplate(): Promise<string> {
  template ??= fetch(TILE_INDEX)
    .then((response) => response.json())
    .then((index: { tiles?: string[] }) => {
      const url = index.tiles?.[0];
      if (!url) throw new Error('The tile index has no tile address');
      return url;
    })
    .catch((error) => {
      template = null; // ask again next time
      throw error;
    });
  return template;
}

// Tiles already read in this session. The map asks for a new box each time
// the user moves or zooms, and most of its tiles were in the box before, so
// each tile is downloaded and read once. The oldest go when the list is full.
const TILES_KEPT = 160;
const read = new Map<string, Promise<City | null>>();

function loadTile(url: string, id: TileId): Promise<City | null> {
  const key = `${id.z}/${id.x}/${id.y}`;
  const kept = read.get(key);
  if (kept) return kept;
  const tile = fetch(
    url.replace('{z}', String(id.z)).replace('{x}', String(id.x)).replace('{y}', String(id.y))
  )
    .then(async (response) =>
      response.ok ? readTile(new Uint8Array(await response.arrayBuffer()), id) : null
    )
    .catch(() => null)
    .then((city) => {
      // A tile that did not arrive is asked for again next time.
      if (!city) read.delete(key);
      return city;
    });
  read.set(key, tile);
  if (read.size > TILES_KEPT) read.delete(read.keys().next().value!);
  return tile;
}

/**
 * The water, streets and place names of a box of coordinates, at a tile
 * zoom. A tile that fails to load leaves a hole in the city; the call only
 * fails when the index cannot be read or no tile at all arrives.
 */
export async function loadCity(bounds: Bounds, zoom = CITY_ZOOM): Promise<CityTiles> {
  const url = await tileTemplate();
  const ids = tilesFor(bounds, zoom);
  const parts = await Promise.all(ids.map((id) => loadTile(url, id)));
  const tiles: CityTiles['tiles'] = [];
  parts.forEach((city, i) => {
    if (city) tiles.push({ key: `${ids[i].z}/${ids[i].x}/${ids[i].y}`, city });
  });
  if (tiles.length === 0) throw new Error('No city tiles arrived');
  return { tiles, places: joinCity(tiles.map((tile) => tile.city)).places };
}
