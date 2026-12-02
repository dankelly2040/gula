import { useEffect, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { CITY_ZOOM, tilesFor } from '../features/city';
import type { Bounds } from '../features/grid';
import { loadCity } from '../lib/city-tiles';

/**
 * The real city inside a box, at a tile zoom: water, streets and place
 * names. Loaded once per set of tiles and kept for the session. It is
 * undefined until the first city has loaded and when it cannot be loaded, and
 * the map then draws without it.
 */
export function useCity(bounds: Bounds, zoom = CITY_ZOOM) {
  const tiles = tilesFor(bounds, zoom)
    .map((t) => `${t.x}/${t.y}`)
    .join(' ');
  return useQuery({
    queryKey: ['city', zoom, tiles],
    queryFn: () => loadCity(bounds, zoom),
    staleTime: Infinity,
    gcTime: 30 * 60 * 1000,
    retry: 1,
    // While the user moves to the next part of the world, the part already
    // drawn stays on screen until the new tiles arrive.
    placeholderData: keepPreviousData,
  });
}

/**
 * A value that follows `value` only after it has stopped changing for `ms`.
 * One pinch can pass through several levels of the map; this keeps the app
 * from downloading the levels in between.
 */
export function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}
