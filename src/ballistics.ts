import * as THREE from 'three';
import { MU, R_EARTH, bearingDeg, centralAngle, latLonToVec3, launchVelocity, vec3ToLatLon, type LatLon } from './geo';

/** Длина экватора Земли, км */
export const EQUATOR_KM = 40075.017;
/** Предел засчитываемого пути: 2 экватора */
export const MAX_PATH_KM = 2 * EQUATOR_KM;
/** Средняя дистанция до Луны, км */
export const MOON_DIST_KM = 384400;
/** Радиус Луны, км */
export const MOON_RADIUS_KM = 1737.4;

export type FlightOutcome =
  | 'impact' // упал на Землю
  | 'orbit' // вышел на орбиту
  | 'escape' // ушёл в космос
  | 'moon' // сближение с Луной
  | 'limit' // пройдено больше 2 экваторов
  | 'timeout'; // не уложился в отведённое время

export interface OrbitElements {
  a: number;
  e: number;
  perigee: number;
  apogee: number;
  period: number;
}

export interface FlightResult {
  points: THREE.Vector3[];
  times: number[];
  /** накопленный путь, км (параллельно points) */
  paths: number[];
  impact: THREE.Vector3 | null;
  impactLatLon: LatLon | null;
  /** время окончания полёта, с */
  tImpact: number;
  apogeeKm: number;
  /** минимальное сближение с Луной, км */
  moonDistKm: number;
  outcome: FlightOutcome;
  /** пройденный путь, км */
  pathKm: number;
  orbit: OrbitElements | null;
}

// гравитация Луны и её сидерический период (для меняющейся позиции)
const MU_MOON = 4902.8;
const MOON_PERIOD_S = 27.321661 * 86400;
/** позиция Луны на текущем шаге интегрирования (RK4 внутри шага её не меняет) */
let stageMoon: THREE.Vector3 | null = null;
const moonDiff = new THREE.Vector3();

function accel(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
  const r2 = p.lengthSq();
  const k = -MU / (r2 * Math.sqrt(r2));
  out.copy(p).multiplyScalar(k);
  // возмущение от Луны: a += −μ_m · (r − r_m) / |r − r_m|³
  if (stageMoon) {
    moonDiff.subVectors(p, stageMoon);
    const d2 = moonDiff.lengthSq();
    if (d2 > 1) out.addScaledVector(moonDiff, -MU_MOON / (d2 * Math.sqrt(d2)));
  }
  return out;
}

/** Оскулирующие элементы орбиты по состоянию (p, v) */
export function orbitElements(p: THREE.Vector3, v: THREE.Vector3): OrbitElements | null {
  const r = p.length();
  const v2 = v.lengthSq();
  const energy = v2 / 2 - MU / r;
  const h = new THREE.Vector3().crossVectors(p, v);
  const hMag = h.length();
  const a = -MU / (2 * energy);
  const eSq = 1 + (2 * energy * hMag * hMag) / (MU * MU);
  if (eSq < 0 || !isFinite(a) || a <= 0) return null;
  const e = Math.sqrt(eSq);
  const perigee = a * (1 - e);
  const apogee = a * (1 + e);
  const period = 2 * Math.PI * Math.sqrt((a * a * a) / MU);
  return { a, e, perigee, apogee, period };
}

export interface PropagateOptions {
  dt0?: number;
  maxT?: number;
  /** шаг сохранения точек, с */
  sampleEverySec?: number;
  /** сохранять ли точки траектории (солверу не нужно) */
  record?: boolean;
  /** предел пути, км */
  maxPathKm?: number;
  /** позиция Луны (км) для детекта сближения */
  moonPos?: THREE.Vector3 | null;
}

const MAX_POINTS = 6000;

export function propagate(origin: THREE.Vector3, velocity: THREE.Vector3, opts: PropagateOptions = {}): FlightResult {
  const dt0 = opts.dt0 ?? 1.0;
  const maxT = opts.maxT ?? 4 * 24 * 3600;
  const sampleEverySec = opts.sampleEverySec ?? 4;
  const record = opts.record ?? true;
  const maxPathKm = opts.maxPathKm ?? MAX_PATH_KM;
  const moonPos = opts.moonPos ?? null;
  const moonAxis = moonPos
    ? new THREE.Vector3().crossVectors(moonPos, new THREE.Vector3(0, 1, 0)).normalize()
    : new THREE.Vector3(0, 1, 0);
  let moonPrevDist = Infinity;

  const p = origin.clone();
  const v = velocity.clone();
  const points: THREE.Vector3[] = record ? [p.clone()] : [];
  const times: number[] = record ? [0] : [];
  const paths: number[] = record ? [0] : [];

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
  const stepDelta = new THREE.Vector3();

  let pathKm = 0;
  let apogeeKm = 0;
  let moonDistKm = Infinity;
  let t = 0;
  let lastSampleT = 0;
  let orbit: OrbitElements | null = null;

  const push = (pos: THREE.Vector3, time: number, pathLen: number) => {
    if (!record) return;
    if (points.length >= MAX_POINTS) {
      for (let i = points.length - 1; i > 0; i -= 2) {
        points.splice(i, 1);
        times.splice(i, 1);
        paths.splice(i, 1);
      }
    }
    points.push(pos.clone());
    times.push(time);
    paths.push(pathLen);
  };

  const finish = (outcome: FlightOutcome, extra: Partial<FlightResult> = {}): FlightResult => {
    push(p, t, pathKm);
    return {
      points,
      times,
      paths,
      impact: null,
      impactLatLon: null,
      tImpact: t,
      apogeeKm,
      moonDistKm,
      outcome,
      pathKm,
      orbit,
      ...extra,
    };
  };

  while (t < maxT) {
    const r = p.length();
    // адаптивный шаг: чем дальше от Земли, тем крупнее
    const dt = dt0 * Math.max(1, Math.pow(r / R_EARTH, 1.5));

    // Луна движется по орбите — берём её положение на момент t
    if (moonPos) {
      const ang = (2 * Math.PI * t) / MOON_PERIOD_S;
      stageMoon = moonPos.clone().applyAxisAngle(moonAxis, ang);
    } else {
      stageMoon = null;
    }
    const prevR = r;
    const prevP = p.clone();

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
    stepDelta.subVectors(p, prevP);
    pathKm += stepDelta.length();

    const nr = p.length();
    if (nr - R_EARTH > apogeeKm) apogeeKm = nr - R_EARTH;
    if (stageMoon) {
      const md = p.distanceTo(stageMoon);
      if (md < moonDistKm) moonDistKm = md;
      // попадание в Луну или прохождение точки минимального сближения —
      // этим и заканчиваем полёт, а не лимитом пути
      if (md < MOON_RADIUS_KM + 25) {
        return finish('moon', { impact: p.clone(), impactLatLon: null });
      }
      if (moonPrevDist < 60000 && md > moonPrevDist + 800) {
        return finish('moon');
      }
      moonPrevDist = md;
    }

    if (!orbit && t > 240) {
      const el = orbitElements(p, v);
      if (el && el.e < 0.05 && el.perigee > R_EARTH - 40) orbit = el;
    }

    // энергия > 0 — снаряд уходит из поля Земли (вторая космическая): лимит пути не действует
    const escaping = v.lengthSq() / 2 - MU / nr > 0;

    if (t - lastSampleT >= sampleEverySec) {
      push(p, t, pathKm);
      lastSampleT = t;
    }

    // 1) падение на Землю (допуск 1.5 км: иначе почти-круговой выстрел «падает» из-за погрешности шага)
    if (!orbit && nr <= R_EARTH - 1.5 && nr < prevR && t > 5) {
      const surf = R_EARTH - 1.5;
      const f = THREE.MathUtils.clamp((prevR - surf) / (prevR - nr || 1e-9), 0, 1);
      const hit = prevP.clone().lerp(p, f);
      const hitSurface = hit.clone().normalize().multiplyScalar(R_EARTH);
      const tHit = t - dt + dt * f;
      const pathHit = pathKm - stepDelta.length() * (1 - f);
      push(hitSurface, tHit, pathHit);
      return {
        points,
        times,
        paths,
        impact: hitSurface,
        impactLatLon: vec3ToLatLon(hitSurface),
        tImpact: tHit,
        apogeeKm,
        moonDistKm,
        outcome: pathHit > maxPathKm ? 'limit' : 'impact',
        pathKm: pathHit,
        orbit,
      };
    }

    // 2) пролёт вплотную к Луне — останавливаем анимацию у цели
    if (moonPos && moonDistKm < MOON_RADIUS_KM + 8000) {
      return finish('moon');
    }

    // 3) ушли за орбиту Луны: дальше не анимируем
    if (nr > MOON_DIST_KM * 1.2) {
      return finish(moonPos && moonDistKm < 150_000 ? 'moon' : 'escape');
    }

    // 4) предел пути: больше двух экваторов
    if (pathKm > maxPathKm && !escaping) {
      return finish(orbit ? 'orbit' : 'limit');
    }
  }

  return finish('timeout');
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
  /** засчитан ли залп */
  valid: boolean;
}

export function simulateShot(
  origin: LatLon,
  target: LatLon,
  params: ShotParams,
  quality: 'fast' | 'full' = 'full',
  moonPos: THREE.Vector3 | null = null,
  limits: { maxPathKm?: number; maxT?: number } = {}
): ShotResult {
  const p0 = latLonToVec3(origin.lat, origin.lon);
  const v0 = launchVelocity(origin.lat, origin.lon, params.speed, params.elevDeg, params.azDeg);
  const maxPathKm = limits.maxPathKm ?? MAX_PATH_KM;
  const flight = propagate(p0, v0, {
    dt0: quality === 'fast' ? 2 : 0.4,
    maxT: limits.maxT ?? 4 * 24 * 3600,
    maxPathKm,
    sampleEverySec: quality === 'fast' ? 1e9 : 3,
    record: quality !== 'fast',
    moonPos,
  });
  const targetVec = latLonToVec3(target.lat, target.lon, 1);
  const missKm = flight.impact ? centralAngle(flight.impact, targetVec) * R_EARTH : Infinity;
  const valid = flight.outcome === 'impact' && flight.pathKm <= maxPathKm;
  return { params, flight, missKm, valid };
}

/** Дальность (центральный угол) для импульсного расчёта */
function rangeAngle(origin: LatLon, params: ShotParams): number {
  const p0 = latLonToVec3(origin.lat, origin.lon);
  const v0 = launchVelocity(origin.lat, origin.lon, params.speed, params.elevDeg, params.azDeg);
  const flight = propagate(p0, v0, { dt0: 1, maxT: 6 * 3600, record: false });
  if (!flight.impact) return Infinity;
  return centralAngle(p0, flight.impact);
}

/**
 * Идеальный залп: азимут — точный пеленг на цель, скорость подбирается бисекцией
 * под заданный угол возвышения, угол — перебором (минимальная необходимая скорость).
 */
export function solveIdeal(origin: LatLon, target: LatLon, limits: { minSpeed: number; maxSpeed: number }): ShotResult {
  const azDeg = bearingDeg(origin, target);
  const targetAngle = centralAngle(latLonToVec3(origin.lat, origin.lon, 1), latLonToVec3(target.lat, target.lon, 1));

  const speedFor = (elevDeg: number): number => {
    const f = (s: number) => rangeAngle(origin, { speed: s, elevDeg, azDeg }) - targetAngle;
    // сетка по скорости: ищем первую точку, где дальность уже не меньше цели
    const N = 36;
    let prevS = -1;
    for (let i = 0; i <= N; i++) {
      const s = limits.minSpeed + (limits.maxSpeed - limits.minSpeed) * (i / N);
      const val = f(s);
      if (val >= 0) {
        if (prevS < 0) return NaN; // цель ближе минимальной дальности на этом угле
        let a = prevS;
        let b = s;
        for (let k = 0; k < 26; k++) {
          const mid = (a + b) / 2;
          const fm = f(mid);
          if (fm < 0) a = mid;
          else b = mid; // в том числе «снаряд улетел» = дальше цели
        }
        return (a + b) / 2;
      }
      prevS = s;
    }
    return NaN; // не дотягиваемся
  };

  let best: { elevDeg: number; speed: number } | null = null;
  for (let elevDeg = 8; elevDeg <= 88; elevDeg += 4) {
    const speed = speedFor(elevDeg);
    if (!isFinite(speed)) continue;
    if (!best || speed < best.speed) best = { elevDeg, speed };
  }
  if (best) {
    const center = best.elevDeg;
    for (let elevDeg = center - 3; elevDeg <= center + 3; elevDeg += 1) {
      const speed = speedFor(elevDeg);
      if (isFinite(speed) && speed < best.speed) best = { elevDeg, speed };
    }
  }
  if (!best) best = { elevDeg: 45, speed: limits.maxSpeed };

  const targetVec = latLonToVec3(target.lat, target.lon, 1);
  const p0 = latLonToVec3(origin.lat, origin.lon);
  const missOf = (p: ShotParams): number => {
    const v0 = launchVelocity(origin.lat, origin.lon, p.speed, p.elevDeg, p.azDeg);
    const f = propagate(p0, v0, { dt0: 0.5, maxT: 6 * 3600, record: false, maxPathKm: Infinity });
    return f.impact ? centralAngle(f.impact, targetVec) * R_EARTH : Infinity;
  };

  let params: ShotParams = { speed: best.speed, elevDeg: best.elevDeg, azDeg };
  let bestMiss = missOf(params);
  // локальная доводка тремя координатами, шаг уменьшается
  const keys: Array<'speed' | 'elevDeg' | 'azDeg'> = ['speed', 'elevDeg', 'azDeg'];
  for (let pass = 0; pass < 5; pass++) {
    const steps = { speed: 0.08 / (pass + 1), elevDeg: 1.5 / (pass + 1), azDeg: 0.8 / (pass + 1) };
    for (const key of keys) {
      for (const sign of [1, -1]) {
        const cand: ShotParams = { ...params, [key]: params[key] + sign * steps[key] };
        if (cand.speed <= 0) continue;
        const m = missOf(cand);
        if (m < bestMiss) {
          bestMiss = m;
          params = cand;
        }
      }
    }
  }

  // округляем до шага ползунков в UI, чтобы игрок мог в точности повторить залп
  let snapped: ShotParams = {
    speed: Math.round(params.speed * 1000) / 1000,
    elevDeg: Math.round(params.elevDeg * 20) / 20,
    azDeg: Math.round(params.azDeg * 20) / 20,
  };
  // добираем лучший вариант по соседним узлам сетки слайдеров
  let bestSnap = snapped;
  let bestSnapMiss = missOf(snapped);
  for (const ds of [-0.001, 0, 0.001]) {
    for (const de of [-0.05, 0, 0.05]) {
      for (const da of [-0.05, 0, 0.05]) {
        const cand: ShotParams = { speed: snapped.speed + ds, elevDeg: snapped.elevDeg + de, azDeg: snapped.azDeg + da };
        if (cand.speed <= 0) continue;
        const m = missOf(cand);
        if (m < bestSnapMiss) {
          bestSnapMiss = m;
          bestSnap = cand;
        }
      }
    }
  }
  snapped = bestSnap;
  return simulateShot(origin, target, snapped, 'full');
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

/** Заголовок и пояснение для не-попадания */
export function outcomeLabel(outcome: FlightOutcome): { title: string; note: string } {
  switch (outcome) {
    case 'orbit':
      return { title: 'Выход на орбиту', note: 'Снаряд не вернулся на Землю — он остался на орбите. Залп не засчитан.' };
    case 'escape':
      return { title: 'Ушёл в космос', note: 'Скорость выше второй космической: снаряд покинул Землю. Город не поражён.' };
    case 'moon':
      return { title: 'Курс на Луну', note: 'Снаряд прошёл рядом с Луной и ушёл дальше. Город не поражён.' };
    case 'limit':
      return {
        title: 'Не засчитано',
        note: `Снаряд прошёл больше двух экваторов (${Math.round(MAX_PATH_KM).toLocaleString('ru-RU')} км) — залп не засчитывается.`,
      };
    case 'timeout':
      return { title: 'Потерян', note: 'Снаряд не вернулся за отведённое время.' };
    default:
      return { title: '', note: '' };
  }
}
