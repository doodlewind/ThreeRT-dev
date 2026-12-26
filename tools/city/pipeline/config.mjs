// Areas the pipeline can build. An area is a block of PLATEAU 3rd-level meshes (~1.1 x 0.9 km each)
// around a centre, or of the `squares` [first row, last row, first column, last column] of the 80 x 80 km first-level
// mesh around the origin; the world origin (0, 0, 0) sits on `origin`. `backdrop` (kilometres) adds the land that far
// around the area as coarse terrain under an aerial photo: the mountains on the horizon.
import path from 'node:path';
import { meshBlock, meshBounds3, meshCode3 } from '../shared/geo.js';

export const AREAS = {
  // (in the order of the city switch; the first is the one the site opens with)
  tokyo: {
    name: 'Tokyo',
    origin: [139.76712, 35.68124], // Tokyo Station, between Marunouchi and Yaesu
    radius: 1,
  },
  shiba: {
    name: 'Shiba (Tokyo Tower)',
    origin: [139.74543, 35.65858], // Tokyo Tower
    radius: 1,
  },
  shibuya: {
    name: 'Shibuya',
    origin: [139.70045, 35.65948], // Shibuya Scramble Crossing [lon, lat]
    radius: 1,                     // 3 x 3 meshes, about 3.4 x 2.8 km
  },
  shinjuku: {
    name: 'Shinjuku',
    origin: [139.7005, 35.6896],   // Shinjuku Station: the skyscraper district to the west, Kabukicho to the north
    radius: 1,
  },
  chiyoda: {
    name: 'Chiyoda (Akihabara)',
    origin: [139.7679, 35.7020],   // Kanda Myojin: north of the Tokyo area, without overlapping it
    radius: 1,
    view: '460,400,420,215,32',    // opens over Akihabara Station
  },
  chuo: {
    name: 'Chuo (Tsukiji, Tsukishima)',
    origin: [139.7800, 35.6560],   // Kachidoki: the waterfront south of the Tokyo area (which has Ginza and Nihonbashi)
    radius: 1,
  },
  centre: {
    name: 'Tokyo (centre)',
    origin: [139.7005, 35.6896],   // Shinjuku Station, as in 'shinjuku': the coordinates of both agree
    squares: [38, 43, 55, 62],     // 9.0 x 5.5 km: Shinjuku and Shibuya to Akihabara, Ginza and Tokyo Station
  },
  fujinomiya: {
    name: 'Fujinomiya (Mt Fuji)',
    origin: [138.6100, 35.2275], // Fujisan Hongu Sengen Taisha, the head shrine of Mt Fuji
    radius: 1,
    backdrop: 30,                  // the summit stands 18 km to the north-east
    view: '0,0,700,305,10',        // the opening view (as ?cam=): over the town towards the mountain
  },
};

// ThreeRT: downloads and compiled output go under assets/city/, with the other downloaded assets (not in git, one copy
// per machine shared by every worktree: the raw data is gigabytes, and a compiled area is a derived database under the
// ODbL). Upstream: the repository root, with data/raw and public/.
// CITY_ROOT names another directory.
export const ROOT = process.env.CITY_ROOT ? path.resolve(process.env.CITY_ROOT) : path.resolve(import.meta.dirname, '../../../assets/city');
export const RAW = path.join(ROOT, 'raw');

// DEM tiles (about 125 m a pixel) and the grid made of them (metres); the photo of all of it (15 m a pixel), and a
// sharper one (4 m) of the land within `near` kilometres: what lies just beyond the last houses
export const BACKDROP = { zoom: 10, step: 120, photoZoom: 13, nearZoom: 15, near: 7 };

// The rectangle `backdrop` kilometres around the origin, in degrees.
export function backdropBox({ origin: [lon, lat] }, backdrop) {
  const dLat = backdrop / 110.95, dLon = backdrop / (111.32 * Math.cos((lat * Math.PI) / 180));
  return { south: lat - dLat, north: lat + dLat, west: lon - dLon, east: lon + dLon };
}

function meshSquares([lon, lat], [r0, r1, c0, c1]) {
  const first = meshCode3(lon, lat).slice(0, 4), out = [];
  for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) out.push(`${first}${Math.floor(r / 10)}${Math.floor(c / 10)}${r % 10}${c % 10}`);
  return out;
}

// --area=<id>, and for one part of a larger city: --squares=r0,r1,c0,c1 --name=<id of the part>. Its coordinates are the area's.
export function resolveArea(argv = process.argv) {
  const option = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
  const known = option('area') ?? 'shibuya', squares = option('squares')?.split(',').map(Number), id = squares ? option('name') : known;
  if (!AREAS[known]) throw new Error(`unknown area "${known}" (known: ${Object.keys(AREAS).join(', ')})`);
  if (squares && (squares.length !== 4 || !id)) throw new Error('--squares=r0,r1,c0,c1 needs a --name');
  const area = squares ? { ...AREAS[known], squares, view: undefined } : AREAS[known];
  const meshes = area.squares ? meshSquares(area.origin, area.squares) : meshBlock(area.origin[0], area.origin[1], area.radius);
  const b = meshes.map(meshBounds3);
  const bbox = {
    south: Math.min(...b.map((m) => m.south)), west: Math.min(...b.map((m) => m.west)),
    north: Math.max(...b.map((m) => m.north)), east: Math.max(...b.map((m) => m.east)),
  };
  return { id, ...area, meshes, bbox, backdropBbox: area.backdrop ? backdropBox(area, area.backdrop) : null, rawDir: path.join(RAW, id), outDir: path.join(ROOT, 'tiles', id) };
}
