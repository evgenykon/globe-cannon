import * as THREE from 'three';

/** Радиус Земли, км */
export const R_EARTH = 6371.0;
/** Гравитационный параметр Земли, км^3/с^2 */
export const MU = 398600.4418;

export interface LatLon {
  lat: number;
  lon: number;
}

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

/** lat/lon -> точка на сфере радиуса r (ECEF: x — lon 0, y — полюс, z — lon +90) */
export function latLonToVec3(lat: number, lon: number, r = R_EARTH): THREE.Vector3 {
  const la = lat * D2R;
  const lo = lon * D2R;
  // z со знаком минус: без этого восток на экране оказывался левее запада (зеркальный глобус)
  return new THREE.Vector3(Math.cos(la) * Math.cos(lo), Math.sin(la), -Math.cos(la) * Math.sin(lo)).multiplyScalar(r);
}

export function vec3ToLatLon(v: THREE.Vector3): LatLon {
  const n = v.clone().normalize();
  return {
    lat: Math.asin(THREE.MathUtils.clamp(n.y, -1, 1)) * R2D,
    lon: Math.atan2(-n.z, n.x) * R2D,
  };
}

/** Центральный угол между двумя векторами, рад */
export function centralAngle(a: THREE.Vector3, b: THREE.Vector3): number {
  const na = a.clone().normalize();
  const nb = b.clone().normalize();
  return Math.acos(THREE.MathUtils.clamp(na.dot(nb), -1, 1));
}

/** Длина дуги по поверхности, км */
export function surfaceDistanceKm(a: THREE.Vector3, b: THREE.Vector3): number {
  return centralAngle(a, b) * R_EARTH;
}

export function distanceKm(a: LatLon, b: LatLon): number {
  return surfaceDistanceKm(latLonToVec3(a.lat, a.lon, 1), latLonToVec3(b.lat, b.lon, 1));
}

/** Начальный пеленг из точки a в точку b, градусы от севера по часовой */
export function bearingDeg(a: LatLon, b: LatLon): number {
  const f1 = a.lat * D2R;
  const f2 = b.lat * D2R;
  const dl = (b.lon - a.lon) * D2R;
  const y = Math.sin(dl) * Math.cos(f2);
  const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
  return (Math.atan2(y, x) * R2D + 360) % 360;
}

export interface LocalFrame {
  up: THREE.Vector3;
  east: THREE.Vector3;
  north: THREE.Vector3;
}

/** Локальная топоцентрическая рамка (ENU) в точке (lat, lon) */
export function localFrame(lat: number, lon: number): LocalFrame {
  const la = lat * D2R;
  const lo = lon * D2R;
  const up = new THREE.Vector3(Math.cos(la) * Math.cos(lo), Math.sin(la), -Math.cos(la) * Math.sin(lo));
  const east = new THREE.Vector3(-Math.sin(lo), 0, -Math.cos(lo));
  const north = new THREE.Vector3().crossVectors(up, east);
  return { up, east, north };
}

/** Вектор скорости вылета: speed км/с, elev — угол к горизонту, az — азимут от севера */
export function launchVelocity(lat: number, lon: number, speed: number, elevDeg: number, azDeg: number): THREE.Vector3 {
  const { up, east, north } = localFrame(lat, lon);
  const el = elevDeg * D2R;
  const az = azDeg * D2R;
  const horizontal = north
    .clone()
    .multiplyScalar(Math.cos(az))
    .addScaledVector(east, Math.sin(az))
    .multiplyScalar(Math.cos(el));
  return horizontal.addScaledVector(up, Math.sin(el)).multiplyScalar(speed);
}

export function formatKm(km: number): string {
  if (!isFinite(km)) return '∞';
  if (km >= 1000) return `${(km / 1000).toFixed(km >= 10000 ? 0 : 1)} тыс. км`;
  if (km >= 100) return `${Math.round(km)} км`;
  if (km >= 10) return `${km.toFixed(1)} км`;
  return `${km.toFixed(2)} км`;
}

export function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m} мин ${s.toString().padStart(2, '0')} с`;
}

/** Координаты в человеческом виде: 55.8° с.ш. 37.6° в.д. */
export function formatCoord(lat: number, lon: number): string {
  const la = `${Math.abs(lat).toFixed(1)}° ${lat >= 0 ? 'с.ш.' : 'ю.ш.'}`;
  const lo = `${Math.abs(lon).toFixed(1)}° ${lon >= 0 ? 'в.д.' : 'з.д.'}`;
  return `${la} ${lo}`;
}
