import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import {
  Canvas,
  Circle,
  Group,
  Path,
  Points,
  RadialGradient,
  Skia,
  Text as SkiaText,
  useFont,
  vec,
  type SkFont,
} from '@shopify/react-native-skia';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import {
  Easing,
  Extrapolation,
  interpolate,
  useAnimatedReaction,
  useDerivedValue,
  useSharedValue,
  withDecay,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import linesJson from '@/data/realm-lines.json';
import { colors } from '@/constants/theme';
import type { City, CityPlace, CityTiles, Line } from '@/features/city';
import { cellCorners, growBounds, type Bounds, type LatLng } from '@/features/grid';
import {
  DISTRICTS,
  LATE_LABEL_DISTRICTS,
  MAX_LEVEL,
  PLACES,
  SEATTLE,
  heatSources,
  kingdomForPoint,
  levelForZoom,
  type Eaten,
  type Kingdom,
  type Place,
} from '@/features/realm';

// The Realm map, drawn by the app instead of a map service, so nothing is on
// it that was not put there. It shows the real city: water in the faintest
// grey with the shore as a thin red line, streets as quiet grey lines, and
// place names. The city comes from OpenStreetMap tiles (features/city), read
// as plain coordinates and drawn here in the app's own look. Heat goes on
// top. Kingdoms are cells of the world grid, but the grid itself is not
// drawn: only the kingdom the user opens shows its shape.
//
// Until the city has loaded, or when it cannot be loaded, the map falls back
// to what ships with the app: Seattle's outline and district names.
//
// Everything is drawn into paths in "base" coordinates: the Web Mercator
// plane, placed so that the frame (the box the map opens on) fills the view.
// Moving and zooming only changes one transform on the UI thread, and line
// widths are divided by the zoom so they stay the same thickness on screen.
//
// Base coordinates do not change while the user moves, so the camera never
// has to be corrected. What changes is the region: the box the city is loaded
// for. When the user moves away from its middle, or zooms out or in past
// what its level is good for, the map asks its owner for a new region, and
// the paths for the new city take the place of the old ones under the same
// camera. A level is a box twice the size of the level before, with less
// detail (see levels in features/realm).

// The district borders in the file are not drawn since the grid: a district
// is no longer a kingdom.
const LINES = linesJson as { outline: LatLng[][]; borders: LatLng[][] };

export type RealmSelection =
  | { kind: 'kingdom'; kingdom: Kingdom }
  | { kind: 'place'; place: Place }
  | null;

/** A name to write on the map, at a coordinate. */
type Props = {
  /**
   * The box the map opens on: it fills the view at zoom 1. See homeRegion in
   * features/realm. A new frame is a new map, and the camera goes back to it.
   */
  frame: Bounds;
  /** The box the city is loaded for. It follows the view. */
  region: Bounds;
  /** The level of the region: 0 is the size of the frame, each one after is twice as big. */
  level: number;
  /** Where the phone is, when the user has allowed location. */
  me: { lat: number; lng: number } | null;
  /** The real city for this region, once it has loaded. */
  city: CityTiles | null;
  yourEaten: Eaten[];
  rivalEaten: Eaten[];
  selection: RealmSelection;
  onSelect: (next: RealmSelection) => void;
  /**
   * Called when the user has moved the view well away from the middle of the
   * region, or zoomed past what its level is good for. The owner answers
   * with a region around this coordinate at this level. The view does not
   * change: only what is drawn under it.
   */
  onMove: (view: { lat: number; lng: number; level: number }) => void;
  /** Space at the bottom that other UI always covers (tab bar, log button). */
  restBottom: number;
  /** Space at the bottom the detail panel covers while something is selected. */
  panelBottom: number;
};

// --- Line weights, in screen points -------------------------------------------
const OUTLINE_WIDTH = 1.4;
const SHORE_WIDTH = 1.2;
const MAJOR_ROAD_WIDTH = 0.9;
const MINOR_ROAD_WIDTH = 0.5;
const FOCUS_WIDTH = 2;

// --- Zoom ---------------------------------------------------------------------
// The zoom is 1 when the frame fills the view. All the way out, a box of the
// widest level fills it.
const MIN_SCALE = 2 ** -MAX_LEVEL;
const MAX_SCALE = 16;
// Past a limit the map still moves with the fingers, but less and less, and
// goes back to the limit when they lift.
const PAST_LIMIT = 0.3;
const BACK_TO_LIMIT = { duration: 380, dampingRatio: 1 };
const LABELS_FROM = 1.45; // district names fade in as the user moves in
const LATE_LABELS_FROM = 2.6; // the six in the crowded middle wait longer
const PLACES_FROM = 3.4; // pizza places appear closer still
const PLACE_TAP_REACH = 18; // screen points

// --- Heat ---------------------------------------------------------------------
// A glow's size on screen at city zoom, from the points eaten at that spot.
const HEAT_MIN_RADIUS = 15;
const HEAT_RADIUS_PER_POINT = 0.42;
const HEAT_MAX_RADIUS = 52;
// Glows grow as the user zooms in, but slower than the map does, so a hot
// spot stays a spot.
const HEAT_ZOOM_GROWTH = 0.55;
// Further out than this a glow stops getting smaller, so a city where the
// user has eaten still shows as a spot on a map of the country.
const HEAT_SMALLEST_AT = 0.3;

const YOU_RGB = '200, 16, 46'; // colors.brand
const RIVAL_RGB = '47, 125, 79'; // colors.rival
const INK_RGB = '31, 27, 27'; // colors.ink
// The city is the ground the heat sits on, so it stays quiet: no blue, water
// one step off white, streets in thin ink. Only the shore is red.
const WATER_COLOR = '#F2F3F5';
const MAJOR_ROAD_COLOR = `rgba(${INK_RGB}, 0.26)`;
const MINOR_ROAD_COLOR = `rgba(${INK_RGB}, 0.13)`;

const EASE_IN_OUT = Easing.bezier(0.77, 0, 0.175, 1);

// --- Projection -----------------------------------------------------------------
// Web Mercator, the same plane as the grid and the tiles. It is right at
// every level, from a city to a country, and it is reversible for taps.

// The city is loaded and drawn this far past the region, as a share of its
// size, so there is ground under the view before the region follows it.
export const CITY_OVERDRAW = 0.35;
// When the middle of the view is this far from the middle of the region, as
// a share of the region's size, the map asks for a region around the view.
// It is less than CITY_OVERDRAW, so the ask comes while there is still
// ground under the view.
const MOVE_AFTER = 0.2;
// A drag can take the middle of the view this far past the region, as a
// share of the region's size, plus half a view. The region follows the drag
// long before that, so this only stops a drag when the app cannot answer.
const PAST_REGION = 0.5;
// The map does not go nearer to a pole than this. Mercator has no pole.
const WORLD_LAT = 80;

// Place names arrive in three steps as the user moves in. Each step only
// takes the names that have room at that zoom.
const NAME_STEPS: (number | undefined)[] = [undefined, 2.2, 4.5];

type Projection = {
  toBase: (lat: number, lng: number) => { x: number; y: number };
  toLatLng: (x: number, y: number) => { lat: number; lng: number };
};

const RAD = Math.PI / 180;

/** A latitude on the Mercator plane, in units the size of a degree of longitude. */
function mercator(lat: number): number {
  const clamped = Math.max(-85, Math.min(85, lat)) * RAD;
  return Math.log(Math.tan(Math.PI / 4 + clamped / 2)) / RAD;
}

function fromMercator(y: number): number {
  return (2 * Math.atan(Math.exp(y * RAD)) - Math.PI / 2) / RAD;
}

/** The projection that makes the frame fill the open part of the view. */
function fit(width: number, height: number, restBottom: number, frame: Bounds): Projection {
  const north = mercator(frame.maxLat);
  const worldWidth = frame.maxLng - frame.minLng;
  const worldHeight = north - mercator(frame.minLat);
  const padX = 22;
  const padTop = 18;
  const usableHeight = height - padTop - restBottom - 12;
  const k = Math.min((width - padX * 2) / worldWidth, usableHeight / worldHeight);
  const left = (width - worldWidth * k) / 2;
  const top = padTop + (usableHeight - worldHeight * k) / 2;
  return {
    toBase: (lat, lng) => ({
      x: left + (lng - frame.minLng) * k,
      y: top + (north - mercator(lat)) * k,
    }),
    toLatLng: (x, y) => ({
      lat: fromMercator(north - (y - top) / k),
      lng: frame.minLng + (x - left) / k,
    }),
  };
}

function overlaps(a: Bounds, b: Bounds): boolean {
  return (
    a.minLat <= b.maxLat && a.maxLat >= b.minLat && a.minLng <= b.maxLng && a.maxLng >= b.minLng
  );
}

/** Lines given as [lat, lng, lat, lng, ...] as one path. */
function cityPath(lines: Line[], project: Projection, close: boolean) {
  const builder = Skia.PathBuilder.Make();
  for (const line of lines) {
    for (let i = 0; i < line.length; i += 2) {
      const { x, y } = project.toBase(line[i], line[i + 1]);
      if (i === 0) builder.moveTo(x, y);
      else builder.lineTo(x, y);
    }
    if (close) builder.close();
  }
  return builder.detach();
}

type TilePaths = {
  key: string;
  water: ReturnType<typeof cityPath>;
  shore: ReturnType<typeof cityPath>;
  majorRoads: ReturnType<typeof cityPath>;
  minorRoads: ReturnType<typeof cityPath>;
};

// The paths of the tiles already drawn, for each projection. Making a tile's
// paths is the big piece of work on the screen, so it is done once per tile.
// The oldest go when the list is full.
const TILE_PATHS_KEPT = 90;
const drawn = new WeakMap<Projection, Map<string, TilePaths>>();

function tilePaths(project: Projection, key: string, city: City): TilePaths {
  let kept = drawn.get(project);
  if (!kept) {
    kept = new Map();
    drawn.set(project, kept);
  }
  let paths = kept.get(key);
  if (!paths) {
    paths = {
      key,
      water: cityPath(city.water, project, true),
      shore: cityPath(city.coast, project, false),
      majorRoads: cityPath(city.majorRoads, project, false),
      minorRoads: cityPath(city.minorRoads, project, false),
    };
    kept.set(key, paths);
    if (kept.size > TILE_PATHS_KEPT) kept.delete(kept.keys().next().value!);
  }
  return paths;
}

type NameLabel = { id: string; text: string; x: number; y: number; from?: number; ramp: number };

const KIND_ORDER: Record<CityPlace['kind'], number> = { city: 0, suburb: 1, town: 1 };

/**
 * Chooses which place names to write and when. The most important names go
 * first; a name is only taken at a step if, at that step's zoom, it does not
 * touch a name already taken.
 */
function placeNames(
  places: CityPlace[],
  project: Projection,
  font: SkFont,
  /** A point the names must stay clear of: the user's own mark and its word. */
  keepClear: { x: number; y: number } | null,
  /** The zoom at which the region of these names fills the view: 1 at level 0. */
  fill: number
): NameLabel[] {
  const ordered = [...places].sort(
    (a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.rank - b.rank || a.name.localeCompare(b.name)
  );
  const waiting = ordered.map((place) => {
    const text = place.name.toUpperCase();
    return { text, width: font.measureText(text).width + 14, ...project.toBase(place.lat, place.lng) };
  });
  const taken: (NameLabel & { width: number })[] = [];
  const height = 20;
  const markReach = 30;
  for (const step of NAME_STEPS) {
    const from = step === undefined ? undefined : step * fill;
    const zoom = from ?? fill;
    for (let i = 0; i < waiting.length; i++) {
      const name = waiting[i];
      if (!name) continue;
      const clear = taken.every(
        (other) =>
          Math.abs(other.x - name.x) * zoom >= (other.width + name.width) / 2 ||
          Math.abs(other.y - name.y) * zoom >= height
      );
      const onMark =
        keepClear !== null &&
        Math.abs(keepClear.x - name.x) * zoom < name.width / 2 + markReach / 2 &&
        Math.abs(keepClear.y - name.y) * zoom < markReach;
      if (!clear || onMark) continue;
      taken.push({
        id: `${name.text}:${i}`,
        text: name.text,
        x: name.x,
        y: name.y,
        from,
        ramp: 0.3 * fill,
        width: name.width,
      });
      waiting[i] = null as never;
    }
  }
  return taken;
}

function linePath(lines: LatLng[][], project: Projection, close: boolean) {
  const builder = Skia.PathBuilder.Make();
  for (const line of lines) {
    line.forEach(([lat, lng], i) => {
      const { x, y } = project.toBase(lat, lng);
      if (i === 0) builder.moveTo(x, y);
      else builder.lineTo(x, y);
    });
    if (close) builder.close();
  }
  return builder.detach();
}

function clamp(value: number, min: number, max: number) {
  'worklet';
  return Math.max(min, Math.min(max, value));
}

/** The zoom past a limit: it follows the fingers, but less and less. */
function soften(zoom: number) {
  'worklet';
  if (zoom < MIN_SCALE) return MIN_SCALE * Math.pow(zoom / MIN_SCALE, PAST_LIMIT);
  if (zoom > MAX_SCALE) return MAX_SCALE * Math.pow(zoom / MAX_SCALE, PAST_LIMIT);
  return zoom;
}

export function RealmMap({
  frame,
  region,
  level,
  me,
  city,
  yourEaten,
  rivalEaten,
  selection,
  onSelect,
  onMove,
  restBottom,
  panelBottom,
}: Props) {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const labelFont = useFont(
    require('@expo-google-fonts/montserrat/800ExtraBold/Montserrat_800ExtraBold.ttf'),
    10.5
  );

  // The camera: screen = base * scale + (tx, ty).
  const scale = useSharedValue(1);
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  const grab = useSharedValue({ tx: 0, ty: 0 });
  // The pinch: the zoom the fingers ask for, which can be past a limit, and
  // the last event, so each event only adds what changed since the one before.
  const asked = useSharedValue(1);
  const pinched = useSharedValue({ scale: 1, x: 0, y: 0, fingers: 0 });
  // What a gesture hands to the JS side: where the camera came to rest, and
  // a tap. The gestures only write here, so they are made once per view size
  // and a new region in the middle of a pinch does not make new gestures
  // under the user's fingers.
  const rested = useSharedValue<{ tx: number; ty: number; zoom: number } | null>(null);
  const tapped = useSharedValue<{ x: number; y: number; zoom: number } | null>(null);
  // The region in base coordinates, and the part of the world the map can
  // show. The limits of a drag come from these.
  const box = useSharedValue({ x0: -1e6, y0: -1e6, x1: 1e6, y1: 1e6 });
  const world = useSharedValue({ x0: -1e9, y0: -1e9, x1: 1e9, y1: 1e9 });

  const width = size?.width ?? 0;
  const height = size?.height ?? 0;
  // The middle of the part of the view that other UI does not cover. The
  // frame is fitted there, so "the middle of the view" is this point.
  const midX = width / 2;
  const midY = (height - restBottom) / 2;

  const project = useMemo(
    () => (size ? fit(size.width, size.height, restBottom, frame) : null),
    [size, restBottom, frame]
  );

  // Seattle's outline, names and places, when any of Seattle can come into view.
  const seattle = overlaps(growBounds(region, CITY_OVERDRAW), SEATTLE);
  const scene = useMemo(() => {
    if (!project) return null;
    return {
      project,
      outline: seattle ? linePath(LINES.outline, project, true) : null,
      labels: seattle
        ? DISTRICTS.map((d) => ({
            id: d.id,
            text: d.name.toUpperCase(),
            late: LATE_LABEL_DISTRICTS.has(d.id),
            ...project.toBase(d.center[0], d.center[1]),
          }))
        : [],
      places: PLACES.map((p) => vec(project.toBase(p.lat, p.lng).x, project.toBase(p.lat, p.lng).y)),
    };
  }, [project, seattle]);

  const regionBox = useMemo(() => {
    if (!project) return null;
    const northWest = project.toBase(region.maxLat, region.minLng);
    const southEast = project.toBase(region.minLat, region.maxLng);
    return { x0: northWest.x, y0: northWest.y, x1: southEast.x, y1: southEast.y };
  }, [project, region]);
  useEffect(() => {
    if (regionBox) box.set(regionBox);
  }, [regionBox, box]);
  useEffect(() => {
    if (!project) return;
    const northWest = project.toBase(WORLD_LAT, -180);
    const southEast = project.toBase(-WORLD_LAT, 180);
    world.set({ x0: northWest.x, y0: northWest.y, x1: southEast.x, y1: southEast.y });
  }, [project, world]);

  // The real city, as paths, tile by tile. A tile drawn before comes from
  // the list, so a new city only costs its new tiles.
  const ground = useMemo(() => {
    if (!project || !city) return null;
    return city.tiles.map((tile) => tilePaths(project, tile.key, tile.city));
  }, [project, city]);

  const mePoint = scene && me ? scene.project.toBase(me.lat, me.lng) : null;
  const cityNames = useMemo(() => {
    if (!scene || !city || !labelFont) return [];
    const drawn = growBounds(region, CITY_OVERDRAW);
    const inside = city.places.filter(
      (p) =>
        p.lat >= drawn.minLat && p.lat <= drawn.maxLat && p.lng >= drawn.minLng && p.lng <= drawn.maxLng
    );
    return placeNames(inside, scene.project, labelFont, mePoint, 2 ** -level);
    // The mark's point is two numbers, new on every render; its coordinates say when it moved.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scene, city, region, level, labelFont, mePoint?.x, mePoint?.y]);

  // A new frame is a new map: the camera goes back to the whole of it. A new
  // region is not: it only changes what is drawn under the camera.
  useEffect(() => {
    scale.set(1);
    tx.set(0);
    ty.set(0);
  }, [frame, scale, tx, ty]);

  // Looks at where the camera is, and asks for a new region when the middle
  // of the view is far from the middle of the region, or when the zoom is
  // past what the region's level is good for.
  const lastAsk = useRef<{ lat: number; lng: number; level: number } | null>(null);
  const follow = useCallback(
    (atTx: number, atTy: number, zoom: number) => {
      if (!project || !regionBox) return;
      const want = levelForZoom(zoom, level);
      const x = (midX - atTx) / zoom;
      const y = (midY - atTy) / zoom;
      const near =
        Math.abs(x - (regionBox.x0 + regionBox.x1) / 2) <=
          (regionBox.x1 - regionBox.x0) * MOVE_AFTER &&
        Math.abs(y - (regionBox.y0 + regionBox.y1) / 2) <=
          (regionBox.y1 - regionBox.y0) * MOVE_AFTER;
      if (want === level && near) return;
      const { lat, lng } = project.toLatLng(x, y);
      // The same ask twice gets the same answer: near a pole the region
      // cannot follow the view, and it must not be asked for again and again.
      const last = lastAsk.current;
      if (
        last &&
        last.level === want &&
        Math.abs(last.lat - lat) < 1e-9 &&
        Math.abs(last.lng - lng) < 1e-9
      ) {
        return;
      }
      lastAsk.current = { lat, lng, level: want };
      onMove({ lat, lng, level: want });
    },
    [project, regionBox, level, onMove, midX, midY]
  );
  useAnimatedReaction(
    () => rested.value,
    (at) => {
      if (!at) return;
      rested.set(null);
      scheduleOnRN(follow, at.tx, at.ty, at.zoom);
    },
    [follow]
  );

  // The kingdom the selection is in, as a shape.
  const focusKingdom =
    selection?.kind === 'kingdom'
      ? selection.kingdom
      : selection?.kind === 'place'
        ? kingdomForPoint(selection.place.lat, selection.place.lng)
        : null;
  const focusPath = useMemo(
    () => (scene && focusKingdom ? linePath([cellCorners(focusKingdom)], scene.project, true) : null),
    // The id says which kingdom it is; the object is new on every tap.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [scene, focusKingdom?.id]
  );

  const heat = useMemo(() => {
    if (!scene) return [];
    const glows = (owner: 'you' | 'rival', eaten: Eaten[]) =>
      heatSources(eaten).map((source) => ({
        key: `${owner}:${source.lat},${source.lng}`,
        rgb: owner === 'you' ? YOU_RGB : RIVAL_RGB,
        radius: Math.min(
          HEAT_MAX_RADIUS,
          HEAT_MIN_RADIUS + source.points * HEAT_RADIUS_PER_POINT
        ),
        ...scene.project.toBase(source.lat, source.lng),
      }));
    // Rival first, so your heat draws on top where the two overlap.
    return [...glows('rival', rivalEaten), ...glows('you', yourEaten)];
  }, [scene, rivalEaten, yourEaten]);

  // --- Camera moves to a selection ----------------------------------------------
  const focusKey =
    selection?.kind === 'kingdom'
      ? `k:${selection.kingdom.id}`
      : selection?.kind === 'place'
        ? `p:${selection.place.id}`
        : null;

  useEffect(() => {
    if (!scene || !selection || !size) return;
    // The part of the view the panel leaves open.
    const openHeight = size.height - panelBottom;
    let target: { x: number; y: number; scale: number };

    if (selection.kind === 'kingdom') {
      const bounds = linePath([cellCorners(selection.kingdom)], scene.project, true).getBounds();
      const fitScale = Math.min(
        (size.width * 0.7) / Math.max(bounds.width, 1),
        (openHeight * 0.7) / Math.max(bounds.height, 1)
      );
      target = {
        x: bounds.x + bounds.width / 2,
        y: bounds.y + bounds.height / 2,
        scale: clamp(fitScale, 1.9, 7),
      };
    } else {
      const at = scene.project.toBase(selection.place.lat, selection.place.lng);
      target = { ...at, scale: Math.max(scale.get(), 6.5) };
    }

    const move = { duration: 460, easing: EASE_IN_OUT };
    const toTx = size.width / 2 - target.x * target.scale;
    const toTy = openHeight / 2 - target.y * target.scale;
    const toScale = target.scale;
    // When the camera is there, the region may have to follow it.
    scale.set(
      withTiming(toScale, move, (finished) => {
        'worklet';
        if (finished) rested.set({ tx: toTx, ty: toTy, zoom: toScale });
      })
    );
    tx.set(withTiming(toTx, move));
    ty.set(withTiming(toTy, move));
    // Only a new selection moves the camera, not a resize or a re-render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey]);

  // --- Gestures -------------------------------------------------------------------
  const handleTap = useCallback(
    (bx: number, by: number, zoom: number) => {
      if (!scene) return;
      if (zoom >= PLACES_FROM) {
        const reach = PLACE_TAP_REACH / zoom;
        let best: Place | null = null;
        let bestDistance = reach;
        PLACES.forEach((place, i) => {
          const d = Math.hypot(scene.places[i].x - bx, scene.places[i].y - by);
          if (d < bestDistance) {
            best = place;
            bestDistance = d;
          }
        });
        if (best) {
          onSelect({ kind: 'place', place: best });
          return;
        }
      }
      const { lat, lng } = scene.project.toLatLng(bx, by);
      onSelect({ kind: 'kingdom', kingdom: kingdomForPoint(lat, lng) });
    },
    [scene, onSelect]
  );
  useAnimatedReaction(
    () => tapped.value,
    (at) => {
      if (!at) return;
      tapped.set(null);
      scheduleOnRN(handleTap, at.x, at.y, at.zoom);
    },
    [handleTap]
  );

  // The region follows the camera while it moves, not only when it comes to
  // rest: in a drag, in a pinch and on the way to a selection. So the map
  // fills in under the fingers, and a drag does not come to an edge.
  useAnimatedReaction(
    () => {
      const zoom = scale.value;
      const b = box.value;
      const x = (midX - tx.value) / zoom;
      const y = (midY - ty.value) / zoom;
      const far =
        Math.abs(x - (b.x0 + b.x1) / 2) > (b.x1 - b.x0) * MOVE_AFTER ||
        Math.abs(y - (b.y0 + b.y1) / 2) > (b.y1 - b.y0) * MOVE_AFTER;
      return far || levelForZoom(zoom, level) !== level;
    },
    (ask, before) => {
      if (ask && !before) scheduleOnRN(follow, tx.value, ty.value, scale.value);
    },
    [level, follow, midX, midY]
  );

  const gesture = useMemo(() => {
    // How far the map may go: the middle of the view stays in the world,
    // and, while a finger is down, near the region (see PAST_REGION).
    const worldLimits = (s: number) => {
      'worklet';
      const w = world.get();
      return {
        minX: midX - w.x1 * s,
        maxX: midX - w.x0 * s,
        minY: midY - w.y1 * s,
        maxY: midY - w.y0 * s,
      };
    };
    const limits = (s: number) => {
      'worklet';
      const b = box.get();
      const w = worldLimits(s);
      const pastX = (b.x1 - b.x0) * PAST_REGION + midX / s;
      const pastY = (b.y1 - b.y0) * PAST_REGION + midY / s;
      return {
        minX: Math.max(w.minX, midX - (b.x1 + pastX) * s),
        maxX: Math.min(w.maxX, midX - (b.x0 - pastX) * s),
        minY: Math.max(w.minY, midY - (b.y1 + pastY) * s),
        maxY: Math.min(w.maxY, midY - (b.y0 - pastY) * s),
      };
    };

    const pan = Gesture.Pan()
      .maxPointers(1)
      .onStart(() => {
        grab.set({ tx: tx.get(), ty: ty.get() });
      })
      .onUpdate((e) => {
        const start = grab.get();
        const l = limits(scale.get());
        tx.set(clamp(start.tx + e.translationX, l.minX, l.maxX));
        ty.set(clamp(start.ty + e.translationY, l.minY, l.maxY));
      })
      .onEnd((e) => {
        // A glide is only held to the world: the region follows it as it goes.
        const l = worldLimits(scale.get());
        // When a glide has stopped by itself, see if the region has to
        // follow. A glide that a new touch cut short does not count.
        const rest = (finished?: boolean) => {
          'worklet';
          if (finished) rested.set({ tx: tx.get(), ty: ty.get(), zoom: scale.get() });
        };
        tx.set(withDecay({ velocity: e.velocityX, clamp: [l.minX, l.maxX] }, rest));
        ty.set(withDecay({ velocity: e.velocityY, clamp: [l.minY, l.maxY] }, rest));
      });

    // Two fingers zoom about the point between them, and carry the map along
    // if that point moves. Each event adds what changed since the one
    // before, so the map does not jump when a finger lifts or comes back.
    const pinch = Gesture.Pinch()
      .onStart((e) => {
        asked.set(scale.get());
        pinched.set({ scale: e.scale, x: e.focalX, y: e.focalY, fingers: e.numberOfPointers });
      })
      .onUpdate((e) => {
        const before = pinched.get();
        pinched.set({ scale: e.scale, x: e.focalX, y: e.focalY, fingers: e.numberOfPointers });
        // With one finger left, the point between the fingers is that finger.
        if (e.numberOfPointers < 2 || before.fingers < 2 || before.scale <= 0) return;
        const now = scale.get();
        asked.set(asked.get() * (e.scale / before.scale));
        const next = soften(asked.get());
        const ratio = next / now;
        const l = limits(next);
        scale.set(next);
        tx.set(clamp(e.focalX - (before.x - tx.get()) * ratio, l.minX, l.maxX));
        ty.set(clamp(e.focalY - (before.y - ty.get()) * ratio, l.minY, l.maxY));
      })
      .onEnd(() => {
        const now = scale.get();
        const next = clamp(now, MIN_SCALE, MAX_SCALE);
        if (next === now) {
          rested.set({ tx: tx.get(), ty: ty.get(), zoom: now });
          return;
        }
        // Past a limit: go back to it, about the point between the fingers.
        const at = pinched.get();
        const ratio = next / now;
        const l = limits(next);
        const restTx = clamp(at.x - (at.x - tx.get()) * ratio, l.minX, l.maxX);
        const restTy = clamp(at.y - (at.y - ty.get()) * ratio, l.minY, l.maxY);
        scale.set(
          withSpring(next, BACK_TO_LIMIT, (finished) => {
            'worklet';
            if (finished) rested.set({ tx: restTx, ty: restTy, zoom: next });
          })
        );
        tx.set(withSpring(restTx, BACK_TO_LIMIT));
        ty.set(withSpring(restTy, BACK_TO_LIMIT));
      });

    const tap = Gesture.Tap()
      .maxDistance(8)
      .onEnd((e, success) => {
        if (!success) return;
        const s = scale.get();
        tapped.set({ x: (e.x - tx.get()) / s, y: (e.y - ty.get()) / s, zoom: s });
      });

    return Gesture.Race(Gesture.Simultaneous(pan, pinch), tap);
  }, [midX, midY, box, world, grab, asked, pinched, rested, tapped, scale, tx, ty]);

  // --- Values every frame derives from the zoom -----------------------------------
  const camera = useDerivedValue(() => [
    { translateX: tx.value },
    { translateY: ty.value },
    { scale: scale.value },
  ]);
  const outlineWidth = useDerivedValue(() => OUTLINE_WIDTH / scale.value);
  const shoreWidth = useDerivedValue(() => SHORE_WIDTH / scale.value);
  const majorRoadWidth = useDerivedValue(() => MAJOR_ROAD_WIDTH / scale.value);
  const minorRoadWidth = useDerivedValue(() => MINOR_ROAD_WIDTH / scale.value);
  const focusWidth = useDerivedValue(() => FOCUS_WIDTH / scale.value);
  const placeOuter = useDerivedValue(() => 8 / scale.value);
  const placeInner = useDerivedValue(() => 4.6 / scale.value);
  const placesOpacity = useDerivedValue(() =>
    interpolate(scale.value, [PLACES_FROM - 0.5, PLACES_FROM], [0, 1], Extrapolation.CLAMP)
  );
  const selectedOuter = useDerivedValue(() => 9 / scale.value);
  const selectedInner = useDerivedValue(() => 5 / scale.value);
  const meRing = useDerivedValue(() => 13 / scale.value);
  const meRingWidth = useDerivedValue(() => 1.4 / scale.value);
  const meOuter = useDerivedValue(() => 8 / scale.value);
  const meInner = useDerivedValue(() => 5.5 / scale.value);

  const selectedPlace =
    scene && selection?.kind === 'place'
      ? scene.project.toBase(selection.place.lat, selection.place.lng)
      : null;

  return (
    <GestureDetector gesture={gesture}>
      <View
        style={styles.fill}
        onLayout={(e) => {
          const { width: w, height: h } = e.nativeEvent.layout;
          if (w !== size?.width || h !== size?.height) setSize({ width: w, height: h });
        }}
        accessible
        accessibilityRole="image"
        accessibilityLabel="Map of kingdoms, with heat where pizza has been eaten"
      >
        {scene ? (
          <Canvas style={styles.fill}>
            <Group transform={camera}>
              {/* The city: water, streets, then the shore on top of both. */}
              {ground ? (
                <>
                  {ground.map((tile) => (
                    <Path key={`water:${tile.key}`} path={tile.water} color={WATER_COLOR} />
                  ))}
                  {ground.map((tile) => (
                    <Path
                      key={`minor:${tile.key}`}
                      path={tile.minorRoads}
                      style="stroke"
                      strokeWidth={minorRoadWidth}
                      strokeJoin="round"
                      strokeCap="round"
                      color={MINOR_ROAD_COLOR}
                    />
                  ))}
                  {ground.map((tile) => (
                    <Path
                      key={`major:${tile.key}`}
                      path={tile.majorRoads}
                      style="stroke"
                      strokeWidth={majorRoadWidth}
                      strokeJoin="round"
                      strokeCap="round"
                      color={MAJOR_ROAD_COLOR}
                    />
                  ))}
                  {ground.map((tile) => (
                    <Path
                      key={`shore:${tile.key}`}
                      path={tile.shore}
                      style="stroke"
                      strokeWidth={shoreWidth}
                      strokeJoin="round"
                      strokeCap="round"
                      color={colors.brand}
                    />
                  ))}
                </>
              ) : scene.outline ? (
                <Path
                  path={scene.outline}
                  style="stroke"
                  strokeWidth={outlineWidth}
                  strokeJoin="round"
                  color={colors.brand}
                />
              ) : null}

              {heat.map((glow) => (
                <HeatGlow
                  key={glow.key}
                  x={glow.x}
                  y={glow.y}
                  radius={glow.radius}
                  rgb={glow.rgb}
                  scale={scale}
                />
              ))}

              {focusPath ? <Path path={focusPath} color={`rgba(${YOU_RGB}, 0.07)`} /> : null}
              {focusPath ? (
                <Path
                  path={focusPath}
                  style="stroke"
                  strokeWidth={focusWidth}
                  strokeJoin="round"
                  color={colors.brand}
                />
              ) : null}

              {/* Pizza places: small rings that appear when the user is close. */}
              <Group opacity={placesOpacity}>
                <Points
                  points={scene.places}
                  mode="points"
                  strokeCap="round"
                  strokeWidth={placeOuter}
                  color={colors.ink}
                />
                <Points
                  points={scene.places}
                  mode="points"
                  strokeCap="round"
                  strokeWidth={placeInner}
                  color={colors.surface}
                />
              </Group>
              {selectedPlace ? (
                <>
                  <Circle cx={selectedPlace.x} cy={selectedPlace.y} r={selectedOuter} color={colors.surface} />
                  <Circle cx={selectedPlace.x} cy={selectedPlace.y} r={selectedInner} color={colors.brand} />
                </>
              ) : null}

              {labelFont && !ground
                ? scene.labels.map((label) => (
                    <MapLabel
                      key={label.id}
                      text={label.text}
                      x={label.x}
                      y={label.y}
                      from={label.late ? LATE_LABELS_FROM : LABELS_FROM}
                      font={labelFont}
                      scale={scale}
                    />
                  ))
                : null}
              {labelFont
                ? cityNames.map((label) => (
                    <MapLabel
                      key={label.id}
                      text={label.text}
                      x={label.x}
                      y={label.y}
                      from={label.from}
                      ramp={label.ramp}
                      font={labelFont}
                      scale={scale}
                    />
                  ))
                : null}

              {/* You are here: a red dot in a ring, with the word under it. */}
              {mePoint ? (
                <>
                  <Circle
                    cx={mePoint.x}
                    cy={mePoint.y}
                    r={meRing}
                    style="stroke"
                    strokeWidth={meRingWidth}
                    color={colors.brand}
                  />
                  <Circle cx={mePoint.x} cy={mePoint.y} r={meOuter} color={colors.surface} />
                  <Circle cx={mePoint.x} cy={mePoint.y} r={meInner} color={colors.brand} />
                  {labelFont ? (
                    <MapLabel
                      text="YOU"
                      x={mePoint.x}
                      y={mePoint.y}
                      below={27}
                      color={colors.brand}
                      font={labelFont}
                      scale={scale}
                    />
                  ) : null}
                </>
              ) : null}
            </Group>
          </Canvas>
        ) : null}
      </View>
    </GestureDetector>
  );
}

/** One hot spot: a radial fade from strong at the middle to nothing at the edge. */
function HeatGlow({
  x,
  y,
  radius,
  rgb,
  scale,
}: {
  x: number;
  y: number;
  radius: number;
  rgb: string;
  scale: SharedValue<number>;
}) {
  // On screen the glow grows as scale^HEAT_ZOOM_GROWTH, so in base
  // coordinates it shrinks as the camera moves in. Far out it keeps one size
  // on screen.
  const r = useDerivedValue(
    () =>
      (radius * Math.pow(Math.max(scale.value, HEAT_SMALLEST_AT), HEAT_ZOOM_GROWTH)) / scale.value
  );
  return (
    <Circle cx={x} cy={y} r={r}>
      <RadialGradient
        c={vec(x, y)}
        r={r}
        colors={[`rgba(${rgb}, 0.5)`, `rgba(${rgb}, 0.2)`, `rgba(${rgb}, 0)`]}
        positions={[0, 0.45, 1]}
      />
    </Circle>
  );
}

/**
 * A name in the sign capitals, the same size at every zoom. With `from` it
 * stays hidden until the user has moved in that far, and `ramp` is how much
 * further in it is fully there. `below` moves it down
 * from its point, in screen points.
 */
function MapLabel({
  text,
  x,
  y,
  from,
  ramp = 0.3,
  below = 4,
  color = colors.ink,
  font,
  scale,
}: {
  text: string;
  x: number;
  y: number;
  from?: number;
  /** How much further in the name is fully there. */
  ramp?: number;
  below?: number;
  color?: string;
  font: SkFont;
  scale: SharedValue<number>;
}) {
  const textWidth = useMemo(() => font.measureText(text).width, [font, text]);
  const transform = useDerivedValue(() => [
    { translateX: x },
    { translateY: y },
    { scale: 1 / scale.value },
  ]);
  const opacity = useDerivedValue(() =>
    from === undefined
      ? 1
      : interpolate(scale.value, [from, from + ramp], [0, 1], Extrapolation.CLAMP)
  );
  return (
    <Group transform={transform} opacity={opacity}>
      {/* A white edge keeps the name readable over lines and heat. */}
      <SkiaText
        text={text}
        x={-textWidth / 2}
        y={below}
        font={font}
        style="stroke"
        strokeWidth={3.5}
        strokeJoin="round"
        color={colors.surface}
      />
      <SkiaText text={text} x={-textWidth / 2} y={below} font={font} color={color} />
    </Group>
  );
}

const styles = StyleSheet.create({
  fill: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
});
