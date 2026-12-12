import * as THREE from 'three';
import { MU, R_EARTH, bearingDeg, centralAngle, latLonToVec3, launchVelocity, vec3ToLatLon, type LatLon } from './geo';

export interface FlightResult {
  /** точки траектории, км (ECEF) */
  points: THREE.Vector3[];
  /** времена для точек, с */
  times: number[];
  impact: THREE.Vector3 | null;
  impactLatLon: LatLon | null;
  tImpact: number;
  /** максимальная высота над поверхностью, км */
  apogeeKm: number;
  /** снаряд ушёл на орбиту / не вернулся за отведённое время */
  orbital: boolean;
}

function accel(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
  const r2 = p.lengthSq();
  const k = -MU / (r2 * Math.sqrt(r2));
  return out.copy(p).multiplyScalar(k);
}

/**
 * Численное интегрирование (RK4) движения в центральном поле.
 * dt в секундах; maxT — предел интегрирования.
 */
export function propagate(
  origin: THREE.Vector3,
  velocity: THREE.Vector3,
  opts: { dt?: number; maxT?: number; sampleEvery?: number; impactAlt?: number } = {}
): FlightResult {
  const dt = opts.dt ?? 1.0;
  const maxT = opts.maxT ?? 4 * 3600;
  const sampleEvery = opts.sampleEvery ?? 5;
  const impactAlt = opts.impactAlt ?? 0;

  const p = origin.clone();
  const v = velocity.clone();
  const points: THREE.Vector3[] = [p.clone()];
  const times: number[] = [0];

  const a1 = new THREE.Vector3();
  const a2 = new THREE.Vector3();
  const a3 = new THREE.Vector3();
  const a4 = new THREE.Vector3();
  const k1p = new THREE.Vector3();
  const k1v = new THREE.Vector3();
  const k2p = new THREE.Vector3();
  const k2v = new THREE.Vector3();
  const k3p = new THREE.Vector3();
  const k3v = new THREE.Vector3();
  const k4p = new THREE.Vector3();
  const k4v = new THREE.Vector3();
  const tmpP = new THREE.Vector3();

  let apogeeKm = 0;
  let t = 0;
  let step = 0;

  while (t < maxT) {
    const prevR = p.length();
    const prevP = p.clone();

    // RK4
    k1p.copy(v);
    k1v.copy(accel(p, a1));
    k2p.copy(v).addScaledVector(k1v, dt * 0.5);
    k2v.copy(accel(tmpP.copy(p).addScaledVector(k1p, dt * 0.5), a2));
    k3p.copy(v).addScaledVector(k2v, dt * 0.5);
    k3v.copy(accel(tmpP.copy(p).addScaledVector(k2p, dt * 0.5), a3));
    k4p.copy(v).addScaledVector(k3v, dt);
    k4v.copy(accel(tmpP.copy(p).addScaledVector(k3p, dt), a4));

    p.addScaledVector(k1p, dt / 6)
      .addScaledVector(k2p, dt / 3)
      .addScaledVector(k3p, dt / 3)
      .addScaledVector(k4p, dt / 6);
    v.addScaledVector(k1v, dt / 6)
      .addScaledVector(k2v, dt / 3)
      .addScaledVector(k3v, dt / 3)
      .addScaledVector(k4v, dt / 6);

    t += dt;
    step++;

    const r = p.length();
    if (r - R_EARTH > apogeeKm) apogeeKm = r - R_EARTH;

    if (r <= R_EARTH + impactAlt && r < prevR && t > 5) {
      // интерполяция точки пересечения поверхности
      const f = (prevR - R_EARTH - impactAlt) / (prevR - r);
      const hit = prevP.lerp(p, THREE.MathUtils.clamp(f, 0, 1));
      const hitSurface = hit.clone().normalize().multiplyScalar(R_EARTH);
      const tHit = t - dt + dt * THREE.MathUtils.clamp(f, 0, 1);
      points.push(hitSurface);
      times.push(tHit);
      return {
        points,
        times,
        impact: hitSurface,
        impactLatLon: vec3ToLatLon(hitSurface),
        tImpact: tHit,
        apogeeKm,
        orbital: false,
      };
    }

    if (step % sampleEvery === 0) {
      points.push(p.clone());
      times.push(t);
    }

    if (r > R_EARTH * 30) {
      return { points, times, impact: null, impactLatLon: null, tImpact: t, apogeeKm, orbital: true };
    }
  }

  return { points, times, impact: null, impactLatLon: null, tImpact: t, apogeeKm, orbital: true };
}

export interface ShotParams {
  speed: number; // км/с
  elevDeg: number;
  azDeg: number;
}

export interface ShotResult {
  params: ShotParams;
  flight: FlightResult;
  /** промах по поверхности, км */
  missKm: number;
}

export function simulateShot(origin: LatLon, target: LatLon, params: ShotParams, quality: 'fast' | 'full' = 'full'): ShotResult {
  const p0 = latLonToVec3(origin.lat, origin.lon);
  const v0 = launchVelocity(origin.lat, origin.lon, params.speed, params.elevDeg, params.azDeg);
  const flight = propagate(p0, v0, {
    dt: quality === 'fast' ? 2 : 0.5,
    maxT: 4 * 3600,
    sampleEvery: quality === 'fast' ? 1000 : 6,
  });
  const targetVec = latLonToVec3(target.lat, target.lon, 1);
  const missKm = flight.impact ? centralAngle(flight.impact, targetVec) * R_EARTH : Infinity;
  return { params, flight, missKm };
}

/** Дальность (центральный угол от старта до точки падения) для заданных параметров, рад */
function rangeAngle(origin: LatLon, params: ShotParams): number {
  const p0 = latLonToVec3(origin.lat, origin.lon);
  const v0 = launchVelocity(origin.lat, origin.lon, params.speed, params.elevDeg, params.azDeg);
  const flight = propagate(p0, v0, { dt: 2, maxT: 4 * 3600, sampleEvery: 1e9 });
  if (!flight.impact) return Infinity;
  return centralAngle(p0, flight.impact);
}

/**
 * Идеальный залп: азимут — точный пеленг на цель, скорость подбирается бисекцией
 * под заданный угол возвышения, угол — перебором (минимальная необходимая скорость).
 */
export function solveIdeal(
  origin: LatLon,
  target: LatLon,
  limits: { minSpeed: number; maxSpeed: number }
): ShotResult {
  const azDeg = bearingDeg(origin, target);
  const targetAngle = centralAngle(latLonToVec3(origin.lat, origin.lon, 1), latLonToVec3(target.lat, target.lon, 1));

  const speedFor = (elevDeg: number): number => {
    let lo = limits.minSpeed;
    let hi = limits.maxSpeed;
    const fLo = rangeAngle(origin, { speed: lo, elevDeg, azDeg }) - targetAngle;
    if (!isFinite(fLo)) return NaN;
    if (fLo > 0) return NaN; // цель ближе минимальной дальности на этом угле
    const fHi = rangeAngle(origin, { speed: hi, elevDeg, azDeg }) - targetAngle;
    if (!isFinite(fHi) || fHi < 0) return NaN; // не дотягиваемся
    for (let i = 0; i < 26; i++) {
      const mid = (lo + hi) / 2;
      const fMid = rangeAngle(origin, { speed: mid, elevDeg, azDeg }) - targetAngle;
      if (!isFinite(fMid)) return NaN;
      if (fMid < 0) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  };

  let best: { elevDeg: number; speed: number } | null = null;
  for (let elevDeg = 8; elevDeg <= 88; elevDeg += 4) {
    const speed = speedFor(elevDeg);
    if (!isFinite(speed)) continue;
    if (!best || speed < best.speed) best = { elevDeg, speed };
  }
  // локальное уточнение угла вокруг найденного
  if (best) {
    const center = best.elevDeg;
    for (let elevDeg = center - 3; elevDeg <= center + 3; elevDeg += 1) {
      const speed = speedFor(elevDeg);
      if (isFinite(speed) && speed < best.speed) best = { elevDeg, speed };
    }
  }
  if (!best) {
    // цель недостижима в пределах ограничений: отдаём максимальную настильную попытку
    best = { elevDeg: 45, speed: limits.maxSpeed };
  }

  const params: ShotParams = {
    speed: Math.round(best.speed * 1000) / 1000,
    elevDeg: Math.round(best.elevDeg * 10) / 10,
    azDeg: Math.round(azDeg * 10) / 10,
  };
  return simulateShot(origin, target, params, 'full');
}

export function scoreForMiss(missKm: number): number {
  if (!isFinite(missKm)) return 0;
  const s = 100 * Math.exp(-missKm / 300);
  return Math.max(0, Math.min(100, Math.round(s)));
}

export function gradeForScore(score: number): { title: string; note: string } {
  if (score >= 98) return { title: 'Снайпер планеты', note: 'Прямое попадание в центр города.' };
  if (score >= 90) return { title: 'Отличный залп', note: 'Город накрыт, цель поражена.' };
  if (score >= 75) return { title: 'Хорошо', note: 'Попадание в городскую агломерацию.' };
  if (score >= 50) return { title: 'Приемлемо', note: 'Пригород / окраина.' };
  if (score >= 25) return { title: 'Слабо', note: 'Промах в пределах десятков километров.' };
  if (score >= 5) return { title: 'Мимо', note: 'Снаряд упал далеко от цели.' };
  return { title: 'Молоко', note: 'Снаряд ушёл в неизвестном направлении.' };
}
