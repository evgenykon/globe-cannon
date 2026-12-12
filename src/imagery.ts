import * as THREE from 'three';

/**
 * Спутниковые снимки: бесплатный сервис Esri World Imagery (XYZ, Web Mercator).
 * Тайлы композитятся в один canvas -> CanvasTexture; UV считаются по Меркатору,
 * поэтому текстура ложится на сферу без искажений по широте.
 */

const ESRI_BASE = 'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile';
const TILE_SIZE = 256;
const MAX_LAT = 85.05112878;
const CONCURRENCY = 10;

export const ATTRIBUTION = 'Imagery © Esri, Maxar, Earthstar Geographics';

export function tileUrl(z: number, x: number, y: number): string {
  return `${ESRI_BASE}/${z}/${y}/${x}`;
}

/** Меркатор: lon -> тайловая координата x (в единицах тайлов) */
export function mercX(lon: number, z: number): number {
  return ((lon + 180) / 360) * Math.pow(2, z);
}

/** Меркатор: lat -> тайловая координата y */
export function mercY(lat: number, z: number): number {
  const la = THREE.MathUtils.clamp(lat, -MAX_LAT, MAX_LAT) * (Math.PI / 180);
  return ((1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2) * Math.pow(2, z);
}

export interface TileLayer {
  canvas: HTMLCanvasElement;
  texture: THREE.CanvasTexture;
  z: number;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  /** lat/lon -> uv в этой текстуре */
  uv(lat: number, lon: number): [number, number];
  dispose(): void;
}

const imageCache = new Map<string, Promise<HTMLImageElement>>();

function loadTileImage(z: number, x: number, y: number): Promise<HTMLImageElement> {
  const key = `${z}/${x}/${y}`;
  const cached = imageCache.get(key);
  if (cached) return cached;
  const p = new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`tile ${key}`));
    img.src = tileUrl(z, x, y);
  });
  imageCache.set(key, p);
  return p;
}

async function pool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const runners = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}

export interface ProgressInfo {
  loaded: number;
  total: number;
  failed: number;
}

function makeLayer(
  canvas: HTMLCanvasElement,
  z: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  mipmaps = true
): TileLayer {
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.generateMipmaps = mipmaps;
  texture.anisotropy = mipmaps ? 4 : 1;
  if (mipmaps) {
    texture.minFilter = THREE.LinearMipmapLinearFilter;
  } else {
    // патчи смотрят почти 1:1, мипмапы им не нужны — экономит треть видеопамяти
    texture.minFilter = THREE.LinearFilter;
  }
  texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  const nx = x1 - x0 + 1;
  const ny = y1 - y0 + 1;
  return {
    canvas,
    texture,
    z,
    x0,
    x1,
    y0,
    y1,
    uv(lat: number, lon: number): [number, number] {
      const u = (mercX(lon, z) - x0) / nx;
      const v = (mercY(lat, z) - y0) / ny;
      return [THREE.MathUtils.clamp(u, 0, 1), THREE.MathUtils.clamp(1 - v, 0, 1)];
    },
    dispose() {
      texture.dispose();
    },
  };
}

/** Композит прямоугольника тайлов [x0..x1] x [y0..y1] зума z */
export async function compositeTiles(
  z: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  onProgress?: (info: ProgressInfo) => void,
  mipmaps = true
): Promise<TileLayer> {
  const nx = x1 - x0 + 1;
  const ny = y1 - y0 + 1;
  const canvas = document.createElement('canvas');
  canvas.width = nx * TILE_SIZE;
  canvas.height = ny * TILE_SIZE;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#0b1a26';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const coords: Array<[number, number]> = [];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) coords.push([x, y]);

  let loaded = 0;
  let failed = 0;
  await pool(coords, CONCURRENCY, async ([x, y]) => {
    try {
      const img = await loadTileImage(z, x, y);
      ctx.drawImage(img, (x - x0) * TILE_SIZE, (y - y0) * TILE_SIZE, TILE_SIZE, TILE_SIZE);
    } catch {
      failed++;
      ctx.fillStyle = '#123043';
      ctx.fillRect((x - x0) * TILE_SIZE, (y - y0) * TILE_SIZE, TILE_SIZE, TILE_SIZE);
    }
    loaded++;
    onProgress?.({ loaded, total: coords.length, failed });
  });

  return makeLayer(canvas, z, x0, x1, y0, y1, mipmaps);
}

/** Освободить раскодированные тайлы: после композита они больше не нужны */
export function releaseTileImages(): void {
  imageCache.clear();
}

/** Весь мир на заданном зуме (Web Mercator, до ±85°) */
export function compositeWorld(z: number, onProgress?: (info: ProgressInfo) => void, mipmaps = true): Promise<TileLayer> {
  const n = Math.pow(2, z);
  return compositeTiles(z, 0, n - 1, 0, n - 1, onProgress, mipmaps);
}

/** Регион вокруг точки: halfSpanDeg — половина охвата по широте/долготе */
export function compositeRegion(
  z: number,
  center: { lat: number; lon: number },
  halfSpanDeg: number,
  onProgress?: (info: ProgressInfo) => void,
  mipmaps = true
): Promise<TileLayer> {
  const west = center.lon - halfSpanDeg;
  const east = center.lon + halfSpanDeg;
  const north = THREE.MathUtils.clamp(center.lat + halfSpanDeg, -MAX_LAT + 0.001, MAX_LAT - 0.001);
  const south = THREE.MathUtils.clamp(center.lat - halfSpanDeg, -MAX_LAT + 0.001, MAX_LAT - 0.001);
  const x0 = Math.floor(mercX(west, z));
  const x1 = Math.floor(mercX(east, z));
  const y0 = Math.floor(mercY(north, z));
  const y1 = Math.floor(mercY(south, z));
  return compositeTiles(z, x0, x1, y0, y1, onProgress, mipmaps);
}

/** Геометрия глобуса: сетка широт/долгот с Меркаторными UV */
export function buildGlobeGeometry(radius: number, layer: TileLayer | null, lonSeg = 384, latSeg = 192): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let j = 0; j <= latSeg; j++) {
    const lat = 90 - (j / latSeg) * 180;
    const la = lat * (Math.PI / 180);
    for (let i = 0; i <= lonSeg; i++) {
      const lon = -180 + (i / lonSeg) * 360;
      const lo = lon * (Math.PI / 180);
      positions.push(Math.cos(la) * Math.cos(lo) * radius, Math.sin(la) * radius, -Math.cos(la) * Math.sin(lo) * radius);
      if (layer) {
        const [u, v] = layer.uv(lat, lon);
        uvs.push(u, v);
      } else {
        uvs.push(i / lonSeg, 1 - j / latSeg);
      }
    }
  }
  for (let j = 0; j < latSeg; j++) {
    for (let i = 0; i < lonSeg; i++) {
      const a = j * (lonSeg + 1) + i;
      const b = a + 1;
      const c = a + lonSeg + 1;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/** Патч-«шапка» на поверхности: детальные тайлы локально */
export function buildPatchGeometry(
  radius: number,
  layer: TileLayer,
  spanLat: number,
  spanLon: number,
  center: { lat: number; lon: number },
  segs = 64
): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let j = 0; j <= segs; j++) {
    const lat = center.lat - spanLat / 2 + (j / segs) * spanLat;
    const la = lat * (Math.PI / 180);
    for (let i = 0; i <= segs; i++) {
      const lon = center.lon - spanLon / 2 + (i / segs) * spanLon;
      const lo = lon * (Math.PI / 180);
      positions.push(Math.cos(la) * Math.cos(lo) * radius, Math.sin(la) * radius, -Math.cos(la) * Math.sin(lo) * radius);
      const [u, v] = layer.uv(lat, lon);
      uvs.push(u, v);
    }
  }
  for (let j = 0; j < segs; j++) {
    for (let i = 0; i < segs; i++) {
      const a = j * (segs + 1) + i;
      const b = a + 1;
      const c = a + segs + 1;
      const d = c + 1;
      // широта здесь растёт с j (в отличие от глобуса), поэтому обход обратный — наружу
      indices.push(a, b, c, b, d, c);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/** Растушёвка краёв текстуры патча: радиальная маска, без прямых швов */
export function featherTexture(texture: THREE.CanvasTexture, canvas: HTMLCanvasElement, featherPx = 64): void {
  const w = canvas.width;
  const h = canvas.height;
  const mask = document.createElement('canvas');
  mask.width = w;
  mask.height = h;
  const m = mask.getContext('2d')!;
  const cx = w / 2;
  const cy = h / 2;
  const R = Math.min(w, h) / 2;
  const inner = Math.max(0.05, 1 - featherPx / R);
  const g = m.createRadialGradient(cx, cy, R * inner, cx, cy, R);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  m.fillStyle = g;
  m.beginPath();
  m.arc(cx, cy, R, 0, Math.PI * 2);
  m.fill();

  const ctx = canvas.getContext('2d')!;
  ctx.save();
  ctx.globalCompositeOperation = 'destination-in';
  ctx.drawImage(mask, 0, 0);
  ctx.restore();
  texture.needsUpdate = true;
}
