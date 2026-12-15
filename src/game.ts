import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { R_EARTH, bearingDeg, distanceKm, formatCoord, formatKm, latLonToVec3, localFrame, vec3ToLatLon, type LatLon } from './geo';
import type { City } from './cities';
import { CITIES } from './cities';
import {
  compositeRegion,
  compositeWorld,
  buildGlobeGeometry,
  buildPatchGeometry,
  featherTexture,
  releaseTileImages,
  ATTRIBUTION,
  type TileLayer,
  type ProgressInfo,
} from './imagery';
import {
  simulateShot,
  solveIdeal,
  scoreForMiss,
  gradeForScore,
  outcomeLabel,
  MAX_PATH_KM,
  MOON_DIST_KM,
  MOON_RADIUS_KM,
  type ShotParams,
  type ShotResult,
} from './ballistics';

const DISPLAY_R = 1;
const KM = 1 / R_EARTH; // км -> единицы сцены
/** высота камеры над базой в режиме наводки, единицы сцены (~570 км) */
const AIM_CAM_DIST = 0.09473; // ~500 км в кадре
/** базовая скорость воспроизведения: секунд симуляции на секунду реального времени */
const BASE_RATE = 100;
/** доступные множители ускорения времени (0 = пауза) */
export const TIME_SCALES = [0, 1, 2, 4, 8, 10];
/** направление на Луну в сцене */
const MOON_DIR = new THREE.Vector3(0.62, 0.22, -0.75).normalize();
const MOON_POS_KM = MOON_DIR.clone().multiplyScalar(MOON_DIST_KM);

/** Перемешивание Фишера—Йетса (список получателей раунда) */
function shuffle<T>(items: T[]): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export interface LandingInfo {
  mode: GameMode;
  /** исход полёта: impact | escape | moon | limit | timeout */
  outcome: string;
  attempt: number;
  maxAttempts: number;
  multiplier: number;
  hit: boolean;
  name: string;
  country: string;
  missKm: number;
  valid: boolean;
  score: number;
  total: number;
  index: number;
  totalCount: number;
  last: boolean;
  ideal: { speed: number; elevDeg: number; azDeg: number };
  mine: { speed: number; elevDeg: number; azDeg: number };
}

export interface Burst {
  points: THREE.Points;
  geom: THREE.BufferGeometry;
  mat: THREE.ShaderMaterial;
  pos: Float32Array;
  vel: Float32Array;
  size: Float32Array;
  alpha: Float32Array;
  maxLife: Float32Array;
  t: number;
  dur: number;
  growth: number;
  drag: number;
  lift: number;
  alphaMax: number;
  up: THREE.Vector3;
}

export type GameMode = 'scatter' | 'golf' | 'moon';

/** сколько посылок в «Разбрасывании» */
export const SCATTER_PARCELS = 5;
/** предельное число ударов в «Гольфе» */
export const GOLF_MAX_SHOTS = 10;
/** попадание в гольфе, км */
export const GOLF_HIT_KM = 100;

/** множитель очков за номер удара: чем раньше попал, тем больше */
export function golfMultiplier(attempt: number): number {
  if (attempt <= 1) return 3;
  if (attempt === 2) return 2.5;
  if (attempt === 3) return 2;
  if (attempt === 4) return 1.6;
  if (attempt === 5) return 1.3;
  if (attempt <= 7) return 1.1;
  return 1;
}

export type Phase = 'loading' | 'setup' | 'aim' | 'flight' | 'delivery' | 'result';

/** Строка итоговой таблицы раунда */
export interface DeliveryRow {
  city: City;
  /** расстояние база → цель по большому кругу, км */
  distanceKm: number;
  /** расстояние между точкой падения и целью, км */
  missKm: number;
  score: number;
  valid: boolean;
}

/** Один загруженный уровень детализации у города */
interface DetailLevel {
  mesh: THREE.Mesh;
  zoom: number;
  usedAt: number;
}

export interface FlightHud {
  t: number;
  altKm: number;
  distTargetKm: number;
  pathKm: number;
  toMoonKm: number;
  paused: boolean;
}

export class Game {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly renderer: THREE.WebGLRenderer;
  readonly controls: OrbitControls;

  private globeMesh: THREE.Mesh | null = null;
  private graticule: THREE.LineSegments | null = null;
  private gridLabels: THREE.Sprite[] = [];
  /** окружность: куда долетит залп в 1 км/с при текущем угле */
  /** облака дыма/пыли */
  private bursts: Burst[] = [];
  private rangeRing!: THREE.Line;
  private rangeLabel!: { sprite: THREE.Sprite; set: (t: string) => void };
  /** рентген-копия маркера цели (видна сквозь шар) */
  private targetGhost: THREE.Group | null = null;
  private parcelTex!: THREE.CanvasTexture;
  private projectileGlow!: THREE.Mesh;
  /** метеорный шлейф за посылкой (для видов со старта и с финиша) */
  private meteorTail!: THREE.Group;
  private meteorSprites: THREE.Sprite[] = [];
  private globeMaterial: THREE.MeshPhongMaterial;
  private detailLevels = new Map<string, Map<number, DetailLevel>>();
  private detailBusy = new Set<string>();
  private lastDetailScan = 0;

  private cannonGroup = new THREE.Group();
  private barrelPivot = new THREE.Group();
  private tiltPivot = new THREE.Group();
  private aimRay: THREE.Line;
  private targetMarker = new THREE.Group();
  private impactMarker = new THREE.Group();
  private moonMesh: THREE.Mesh;
  private fillLight!: THREE.DirectionalLight;

  // приборы у базы: компас, дуга угла, шкала силы
  private gauges = new THREE.Group();
  private elevArc!: THREE.Line;
  private elevLabel!: { sprite: THREE.Sprite; set: (t: string) => void };
  private elevHorizon!: THREE.Line;
  private baseLabel!: { sprite: THREE.Sprite; set: (t: string) => void };
  private missLine!: THREE.Line;
  private deliveryFocus: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
  private missLabel!: { sprite: THREE.Sprite; set: (t: string, s2?: string) => void };

  private projectile: THREE.Mesh;
  private actualTrail: THREE.Line;
  private actualTrailGeom: THREE.BufferGeometry;
  private idealLine: THREE.Line;

  private origin: City | null = null;
  private target: City | null = null;
  private params: ShotParams = { speed: 6.5, elevDeg: 45, azDeg: 0 };
  private result: ShotResult | null = null;

  phase: Phase = 'loading';
  timeScale = 1;
  private clock = new THREE.Clock();

  private flightPoints: THREE.Vector3[] = [];
  private flightTimes: number[] = [];
  private flightPaths: number[] = [];
  private flightT = 0;
  private flightEndT = 0;
  private playRate = BASE_RATE;
  /** до какого момента камера слушается игрока (вращение вокруг посылки) */
  private userOrbitUntil = 0;
  /** сколько секунд камера задерживается у пушки, показывая дым старта */
  private launchHold = 0;
  /** задержка камеры на месте падения, пока пыль разлетается */
  private landHold = 0;
  /** режим камеры в полёте: сбоку / из посылки / со старта / с финиша */
  flightCamMode: 'side' | 'far' | 'parcel' | 'launch' | 'finish' = 'side';
  private raycaster = new THREE.Raycaster();
  /** плавный возврат камеры к точке старта по кнопке */
  private focusingBase = false;
  private animating = false;

  onPhase?: (phase: Phase) => void;
  onWorldProgress?: (info: ProgressInfo) => void;
  onRegionProgress?: (info: ProgressInfo) => void;
  onFlight?: (hud: FlightHud) => void;
  /** параметры изменились клавиатурой — UI обновляет ползунки */
  onControlsChanged?: (p: ShotParams) => void;
  onZoom?: (spanKm: number) => void;
  onCamMode?: (mode: 'side' | 'far' | 'parcel' | 'launch' | 'finish') => void;
  onLanding?: (info: LandingInfo) => void;
  onMessage?: (text: string, index: number, total: number) => void;
  onDelivery?: (row: DeliveryRow, ideal: ShotResult) => void;
  onRoundEnd?: (rows: DeliveryRow[], total: number) => void;
  onError?: (msg: string) => void;

  // состояние раунда
  mode: GameMode = 'scatter';
  /** уровень сложности: 1..5, дальность растёт, 5 — Луна */
  level = 1;
  /** цель — Луна (уровень 5) */
  moonTarget = false;
  private golfAttempt = 0;
  private golfDone = false;
  /** для режима «на Луну»: пять разных точек старта на Земле */
  private moonBases: City[] = [];
  private aimFocus: 'base' | 'target' = 'base';
  private launchAnimAt = 0;
  /** когда последний раз подсыпали дым в точке падения */
  private landingSmokeAt = 0;
  private landingAt = 0;
  /** прокат посылки после касания: старт, направление, длина, время начала */
  private rollFrom: THREE.Vector3 | null = null;
  private rollDir: THREE.Vector3 | null = null;
  private rollLen = 0;
  private rollT0 = 0;
  private skidLine?: THREE.Line;
  /** кинематографичные ракурсы сцены результата */
  private impactCity: City | null = null;
  private cineShots = 0;
  private cineNext = 0;
  /** нажатые клавиши: A/D — азимут, W/S — угол к горизонту */
  private keys = new Set<string>();
  private railParcel?: THREE.Mesh;
  private cloudMesh?: THREE.Mesh;
  private cloudTex?: THREE.CanvasTexture;
  /** камера привязана к направлению ствола (кнопка у ползунка) */
  azLinked = false;
  /** дистанция и угол камеры в момент включения привязки */
  private azLinkDist = 0.0107;
  private azLinkEl = 0.35;
  private navPanel?: THREE.Mesh;
  private navTex?: THREE.CanvasTexture;
  private deliveryTargets: City[] = [];
  private deliveryIndex = 0;
  private rows: DeliveryRow[] = [];
  private pendingAdvance: number | null = null;

  constructor(private container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    container.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(45, container.clientWidth / container.clientHeight, 0.005, 800);
    this.camera.position.set(0, 0.6, 2.2);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.rotateSpeed = 0.55;
    this.controls.zoomSpeed = 0.9;
    this.controls.zoomToCursor = true;
    this.controls.minDistance = 0.02;
    this.controls.maxDistance = 140;
    // правая кнопка — вращение вокруг цели съёмки (посылки в полёте)
    this.controls.mouseButtons.RIGHT = THREE.MOUSE.ROTATE;
    // --- навигация «как в Google Earth»: тянем за точку под курсором ---
    const cv = this.renderer.domElement;
    // capture: true — цепляем точку ДО того, как OrbitControls начнёт вращение
    cv.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !this.controls.enabled) return;
      // на наводке центр вращения — всегда точка старта, хватать точку под курсором нельзя
      if (this.phase === 'aim') return;
      const hit = this.pickSurface(e.clientX, e.clientY);
      if (hit) {
        this.controls.target.copy(hit).multiplyScalar(1.004);
        this.controls.update();
      }
    }, true);

    // --- вращение в наводке своим обработчиком: OrbitControls с наклонным «верхом»
    //     в южном полушарии перепутывает оси, и камера «не крутится» по горизонтали
    let aimDrag: { x: number; y: number; id: number } | null = null;
    cv.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !this.controls.enabled) return;
      if (this.phase !== 'aim' && this.phase !== 'setup') return;
      aimDrag = { x: e.clientX, y: e.clientY, id: e.pointerId };
      this.controls.enableRotate = false;
    }, true);
    cv.addEventListener('pointermove', (e) => {
      if (!aimDrag || e.pointerId !== aimDrag.id) return;
      const dx = e.clientX - aimDrag.x;
      const dy = e.clientY - aimDrag.y;
      aimDrag.x = e.clientX;
      aimDrag.y = e.clientY;
      this.orbitAimBy(dx, dy);
      e.stopPropagation();
    }, true);
    const endAimDrag = (): void => {
      if (!aimDrag) return;
      aimDrag = null;
      this.controls.enableRotate = true;
    };
    cv.addEventListener('pointerup', endAimDrag, true);
    cv.addEventListener('pointercancel', endAimDrag, true);

    // клавиатура: A/D поворачивают ствол, W/S меняют угол
    // работаем по физическим клавишам (e.code) — раскладка не важна,
    // поэтому русские Ф/В/Ц/Ы работают так же, как A/D/W/S
    const KEYMAP: Record<string, string> = {
      KeyA: 'left', KeyD: 'right', KeyW: 'up', KeyS: 'down',
      KeyQ: 'slower', KeyE: 'faster',
      ф: 'left', в: 'right', ц: 'up', ы: 'down', й: 'slower', у: 'faster',
    };
    const keyName = (e: KeyboardEvent): string | undefined =>
      KEYMAP[e.code] ?? KEYMAP[e.key.toLowerCase()];
    window.addEventListener('keydown', (e) => {
      if (this.phase !== 'aim' && this.phase !== 'setup') return;
      if (e.code === 'Space') {
        // Пробел = «Выслать»
        e.preventDefault();
        this.fire();
        return;
      }
      const k = keyName(e);
      if (k) {
        this.keys.add(k);
        e.preventDefault();
      }
    });
    window.addEventListener('keyup', (e) => {
      const k = keyName(e);
      if (k) this.keys.delete(k);
    });
    window.addEventListener('blur', () => this.keys.clear());

    this.controls.addEventListener('start', () => {
      this.userOrbitUntil = Number.POSITIVE_INFINITY;
    });
    this.controls.addEventListener('end', () => {
      this.userOrbitUntil = performance.now() + 2500;
    });

    this.scene.background = new THREE.Color(0x05070d);
    this.addLights();
    this.addStars();

    this.globeMaterial = new THREE.MeshPhongMaterial({ color: 0x1b3b52, shininess: 2, specular: 0x111111 });
    this.buildGlobe(null);
    this.buildGraticule();
    this.buildClouds();
    this.addAtmosphere();

    // Луна
    this.moonMesh = new THREE.Mesh(
      new THREE.SphereGeometry(MOON_RADIUS_KM * KM, 64, 48),
      new THREE.MeshStandardMaterial({ map: this.makeMoonTexture(), roughness: 1, metalness: 0 })
    );
    this.moonMesh.position.copy(MOON_DIR).multiplyScalar(MOON_DIST_KM * KM);
    this.scene.add(this.moonMesh);

    this.aimRay = this.makeLine(0x35e0ff, 0.9);
    this.aimRay.visible = false;
    this.rangeRing = new THREE.Line(
      new THREE.BufferGeometry(),
      new THREE.LineDashedMaterial({ color: 0x8fe3ff, dashSize: 0.0022, gapSize: 0.0018, transparent: true, opacity: 0.5 })
    );
    this.rangeRing.frustumCulled = false;
    this.rangeRing.renderOrder = 12;
    this.rangeRing.visible = false;
    this.scene.add(this.rangeRing);

    this.rangeLabel = this.makeTextSprite('1 км/с', 0.0022, '#8fe3ff');
    this.rangeLabel.sprite.visible = false;
    this.scene.add(this.rangeLabel.sprite);

    this.actualTrailGeom = new THREE.BufferGeometry();
    this.actualTrail = new THREE.Line(this.actualTrailGeom, new THREE.LineBasicMaterial({ color: 0xffc447 }));
    this.actualTrail.frustumCulled = false;
    this.actualTrail.visible = false;
    this.scene.add(this.actualTrail);
    this.idealLine = this.makeLine(0x64f0a0, 0.85);
    this.idealLine.visible = false;
    this.scene.add(this.idealLine);

    this.parcelTex = this.makeParcelTexture();
    this.projectile = new THREE.Mesh(new THREE.BoxGeometry(0.008, 0.008, 0.008), new THREE.MeshBasicMaterial({ map: this.parcelTex }));
    this.projectile.visible = false;
    const tape = new THREE.Mesh(new THREE.BoxGeometry(0.0086, 0.0016, 0.0086), new THREE.MeshBasicMaterial({ color: 0xe8e2d6 }));
    this.projectile.add(tape);
    const glow = new THREE.Mesh(
      new THREE.SphereGeometry(0.011, 16, 12),
      new THREE.MeshBasicMaterial({ color: 0xff8844, transparent: true, opacity: 0.22, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    this.projectile.add(glow);
    this.projectileGlow = glow;
    this.scene.add(this.projectile);

    {
      const glowTex = this.makeGlowTexture();
      this.meteorTail = new THREE.Group();
      for (let i = 0; i < 26; i++) {
        const sp = new THREE.Sprite(
          new THREE.SpriteMaterial({
            map: glowTex,
            color: 0xffb059,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
          })
        );
        sp.renderOrder = 30;
        this.meteorTail.add(sp);
        this.meteorSprites.push(sp);
      }
      this.meteorTail.visible = false;
      this.scene.add(this.meteorTail);
    }

    this.cannonGroup.visible = false;
    this.scene.add(this.cannonGroup);
    this.buildLauncher();
    this.buildGauges();
    this.missLine = new THREE.Line(
      new THREE.BufferGeometry(),
      new THREE.LineDashedMaterial({ color: 0xffc447, dashSize: 0.004, gapSize: 0.003, transparent: true, opacity: 0.95 })
    );
    this.missLine.frustumCulled = false;
    this.missLine.visible = false;
    this.missLine.renderOrder = 40;
    this.scene.add(this.missLine);
    this.missLabel = this.makeTextSprite('', 0.0035, '#ffc447');
    this.missLabel.sprite.visible = false;
    this.scene.add(this.missLabel.sprite);

    this.targetMarker.visible = false;
    this.scene.add(this.targetMarker);
    this.impactMarker.visible = false;
    this.scene.add(this.impactMarker);

    window.addEventListener('resize', () => this.onResize());
    this.renderer.setAnimationLoop(() => this.tick());
  }

  // ---------- сцена ----------

  private addLights(): void {
    const sun = new THREE.DirectionalLight(0xfff5e8, 2.4);
    sun.position.set(60, 30, 45);
    this.scene.add(sun);
    this.scene.add(new THREE.AmbientLight(0x9bb6cc, 1.1));
    const rim = new THREE.DirectionalLight(0x3d6fbf, 0.6);
    rim.position.set(-4, -1, -3);
    this.scene.add(rim);

    // заполняющий свет от камеры: модель пушки не проваливается в чёрное при любом ракурсе
    this.fillLight = new THREE.DirectionalLight(0xcfe0ff, 1.25);
    this.scene.add(this.fillLight);
    this.scene.add(this.fillLight.target);
  }

  private addStars(): void {
    const count = 5000;
    const pos = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const v = new THREE.Vector3().randomDirection().multiplyScalar(90 + Math.random() * 120);
      pos.set([v.x, v.y, v.z], i * 3);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.scene.add(
      new THREE.Points(geo, new THREE.PointsMaterial({ color: 0xdfe9ff, size: 0.35, sizeAttenuation: true, transparent: true, opacity: 0.85 }))
    );
  }

  /** Процедурная текстура Луны: моря и кратеры (без внешних ассетов) */
  private makeMoonTexture(): THREE.CanvasTexture {
    const w = 1024;
    const h = 512;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    let seed = 1337;
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    ctx.fillStyle = '#b7b3ad';
    ctx.fillRect(0, 0, w, h);

    // тёмные «моря»
    for (let i = 0; i < 26; i++) {
      const x = rnd() * w;
      const y = 60 + rnd() * (h - 120);
      const r = 40 + rnd() * 130;
      const g = ctx.createRadialGradient(x, y, r * 0.1, x, y, r);
      g.addColorStop(0, 'rgba(96,94,92,0.75)');
      g.addColorStop(1, 'rgba(96,94,92,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }

    // кратеры: тёмная внутренность + светлый обод
    for (let i = 0; i < 520; i++) {
      const x = rnd() * w;
      const y = rnd() * h;
      const r = 1.5 + Math.pow(rnd(), 3) * 26;
      const g = ctx.createRadialGradient(x, y, r * 0.2, x, y, r);
      g.addColorStop(0, `rgba(66,64,62,${0.28 + rnd() * 0.22})`);
      g.addColorStop(0.75, `rgba(84,82,79,${0.20 + rnd() * 0.16})`);
      g.addColorStop(1, 'rgba(96,94,91,0.02)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x - r * 0.12, y - r * 0.12, r * 0.98, Math.PI * 0.15, Math.PI * 1.15);
      ctx.strokeStyle = `rgba(224,221,214,${0.30 + rnd() * 0.3})`;
      ctx.lineWidth = Math.max(0.5, r * 0.13);
      ctx.stroke();
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }

  private addAtmosphere(): void {
    // Свечение считается по высоте прохождения луча над сферой:
    // exp(-(d - R)/H) — у лимба максимум, наружу плавный спад без геометрической отсечки.
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      blending: THREE.AdditiveBlending,
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        uR: { value: DISPLAY_R },
        uH: { value: 0.034 },
        uK: { value: 0.82 },
        uColor: { value: new THREE.Color(0x3f8dff) },
      },
      vertexShader: `
        varying vec3 vWorld;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorld = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform float uR;
        uniform float uH;
        uniform float uK;
        uniform vec3 uColor;
        varying vec3 vWorld;
        void main() {
          vec3 ro = cameraPosition;
          vec3 rd = normalize(vWorld - ro);
          float b = dot(ro, rd);
          float c = dot(ro, ro) - uR * uR;
          float disc = b * b - c;
          float d;
          if (disc > 0.0) {
            // луч пересекает планету — свечение вдоль лимба
            d = uR;
          } else {
            d = length(ro + rd * (-b));
          }
          float h = max(d - uR, 0.0);
          float a = exp(-h / uH) * uK;
          gl_FragColor = vec4(uColor * a, a);
        }
      `,
    });
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(DISPLAY_R * 1.35, 64, 48), mat);
    this.scene.add(mesh);
  }

  /** Сетка меридианов и параллелей поверх шара */
  private buildGraticule(): void {
    const pts: number[] = [];
    const r = DISPLAY_R * 1.0016;
    const put = (lat: number, lon: number) => {
      const v = latLonToVec3(lat, lon, r);
      pts.push(v.x, v.y, v.z);
    };
    for (let lat = -75; lat <= 75; lat += 15) {
      for (let lon = -180; lon < 180; lon += 2) {
        put(lat, lon);
        put(lat, lon + 2);
      }
    }
    for (let lon = -180; lon < 180; lon += 15) {
      for (let lat = -88; lat < 88; lat += 2) {
        put(lat, lon);
        put(lat + 2, lon);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    if (this.graticule) {
      this.scene.remove(this.graticule);
      this.graticule.geometry.dispose();
    }
    this.graticule = new THREE.LineSegments(
      geo,
      new THREE.LineBasicMaterial({ color: 0x8fe3ff, transparent: true, opacity: 0.22, depthWrite: false })
    );
    this.graticule.renderOrder = 2;
    this.scene.add(this.graticule);

    // числа у каждой линии сетки: одна мелкая цифра, привязанная к линии
    this.gridLabels = [];
    for (let lon = -180; lon < 180; lon += 15) {
      const t = lon === 0 ? '0°' : `${Math.abs(lon % 360)}°${lon > 0 ? 'В' : 'З'}`;
      const lb = this.makeTextSprite(t, 0.02, '#bfe4ff');
      lb.sprite.userData.gridLine = { kind: 'mer', value: lon };
      lb.sprite.userData.aspect = 0.5 + 0.55 * t.length;
      this.scene.add(lb.sprite);
      this.gridLabels.push(lb.sprite);
    }
    for (let lat = -75; lat <= 75; lat += 15) {
      const t = lat === 0 ? '0°' : `${Math.abs(lat)}°${lat > 0 ? 'С' : 'Ю'}`;
      const lb = this.makeTextSprite(t, 0.02, '#bfe4ff');
      lb.sprite.userData.gridLine = { kind: 'par', value: lat };
      lb.sprite.userData.aspect = 0.5 + 0.55 * t.length;
      this.scene.add(lb.sprite);
      this.gridLabels.push(lb.sprite);
    }
  }

  private buildGlobe(layer: TileLayer | null): void {
    if (this.globeMesh) {
      this.scene.remove(this.globeMesh);
      this.globeMesh.geometry.dispose();
    }
    const geo = buildGlobeGeometry(DISPLAY_R, layer, 384, 192);
    if (layer) {
      if (this.globeMaterial.map) {
        // старая текстура (зум 2) больше не нужна — освобождаем видеопамять
        this.globeMaterial.map.dispose();
        this.globeMaterial.map = null;
      }
      this.globeMaterial.map = layer.texture;
      this.globeMaterial.color.set(0xffffff);
      this.globeMaterial.needsUpdate = true;
    }
    this.globeMesh = new THREE.Mesh(geo, this.globeMaterial);
    this.scene.add(this.globeMesh);
  }

  /** Облако дыма/пыли: точки с шейдерным размером и затуханием */
  private spawnBurst(o: {
    at: THREE.Vector3;
    dir: THREE.Vector3;
    count: number;
    color: number;
    speed: number;
    spread: number;
    dur: number;
    size0: number;
    growth: number;
    drag: number;
    lift: number;
    alphaMax?: number;
  }): void {
    const n = o.count;
    const pos = new Float32Array(n * 3);
    const vel = new Float32Array(n * 3);
    const size = new Float32Array(n);
    const alpha = new Float32Array(n);
    const maxLife = new Float32Array(n);
    const up = o.at.clone().normalize();
    const rnd = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      const i3 = i * 3;
      rnd.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(o.spread);
      const dir = o.dir.clone().add(rnd).normalize();
      const sp = o.speed * (0.45 + Math.random());
      pos[i3] = o.at.x + (Math.random() - 0.5) * o.size0;
      pos[i3 + 1] = o.at.y + (Math.random() - 0.5) * o.size0;
      pos[i3 + 2] = o.at.z + (Math.random() - 0.5) * o.size0;
      vel[i3] = dir.x * sp;
      vel[i3 + 1] = dir.y * sp;
      vel[i3 + 2] = dir.z * sp;
      size[i] = o.size0 * (0.7 + Math.random() * 0.9);
      alpha[i] = 1;
      maxLife[i] = o.dur * (0.65 + Math.random() * 0.55);
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geom.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
    geom.setAttribute('aAlpha', new THREE.BufferAttribute(alpha, 1));
    const mat = new THREE.ShaderMaterial({
      uniforms: { uColor: { value: new THREE.Color(o.color) }, uScale: { value: 600 } },
      vertexShader: `
        attribute float aSize;
        attribute float aAlpha;
        uniform float uScale;
        varying float vA;
        void main() {
          vA = aAlpha;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = aSize * uScale / max(0.0005, -mv.z);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        uniform vec3 uColor;
        varying float vA;
        void main() {
          vec2 d = gl_PointCoord - vec2(0.5);
          float r = length(d);
          if (r > 0.5) discard;
          float a = smoothstep(0.5, 0.05, r) * vA;
          gl_FragColor = vec4(uColor, a);
        }`,
      transparent: true,
      depthWrite: false,
    });
    const points = new THREE.Points(geom, mat);
    points.frustumCulled = false;
    points.renderOrder = 40;
    this.scene.add(points);
    this.bursts.push({
      points,
      geom,
      mat,
      pos,
      vel,
      size,
      alpha,
      maxLife,
      t: 0,
      dur: o.dur,
      growth: o.growth,
      drag: o.drag,
      lift: o.lift,
      alphaMax: o.alphaMax ?? 0.55,
      up,
    });
  }

  /** Дым старта у среза направляющей */
/** Пыль в точке падения */
  /** Тонкий столб дыма, который поднимается и рассеивается */
  private smokeColumn(at: THREE.Vector3): void {
    const up = at.clone().normalize();
    this.spawnBurst({
      at: at.clone().addScaledVector(up, 0.0006),
      dir: up,
      count: 14,
      color: 0x9aa0a8,
      speed: 0.0048,
      spread: 0.07,
      dur: 7.5,
      size0: 0.0008,
      growth: 0.0035,
      drag: 0.35,
      lift: 0.00055,
      alphaMax: 0.26,
    });
  }

  private landingDust(at: THREE.Vector3): void {
    const up = at.clone().normalize();
    this.spawnBurst({
      at,
      dir: up.clone().multiplyScalar(0.35).addScaledVector(new THREE.Vector3(0, 1, 0), 0.05).normalize(),
      count: 90,
      color: 0xdccdb0,
      speed: 0.016,
      spread: 1.6,
      dur: 3.4,
      size0: 0.006,
      growth: 0.016,
      drag: 1.6,
      lift: 0.00012,
      alphaMax: 0.34,
    });
  }

  /** Числа сетки: держим рядом с линией в поле зрения и постоянного мелкого размера на экране */
  /** Радиальное свечение для шлейфа и искр */
  private makeGlowTexture(): THREE.CanvasTexture {
    const S = 128;
    const cv = document.createElement('canvas');
    cv.width = S;
    cv.height = S;
    const g = cv.getContext('2d')!;
    const grd = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    grd.addColorStop(0, 'rgba(255,255,255,1)');
    grd.addColorStop(0.25, 'rgba(255,236,200,0.85)');
    grd.addColorStop(0.6, 'rgba(255,170,80,0.28)');
    grd.addColorStop(1, 'rgba(255,140,60,0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, S, S);
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  /** Метеорный шлейф: облачко свечения, тянущееся за посылкой по её траектории */
  private updateMeteorTail(pos: THREE.Vector3, idx: number): void {
    const n = this.meteorSprites.length;
    const dist = this.camera.position.distanceTo(pos);
    const worldPerPx = (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * dist) /
      this.renderer.domElement.clientHeight;
    const span = 150;
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      const jf = idx - t * span;
      let p: THREE.Vector3;
      if (jf >= 1) {
        const j0 = Math.floor(jf);
        const f = jf - j0;
        const a = this.flightPoints[Math.min(j0, this.flightPoints.length - 1)];
        const b = this.flightPoints[Math.min(j0 + 1, this.flightPoints.length - 1)];
        p = a.clone().lerp(b, f);
      } else if (jf >= 0) {
        p = pos.clone().lerp(this.flightPoints[0], jf);
      } else {
        p = this.flightPoints[0].clone();
      }
      const sp = this.meteorSprites[i];
      sp.position.copy(p);
      const px = 26 * Math.pow(1 - t, 1.5) + 5; // 26 → 5 px
      sp.scale.setScalar(px * worldPerPx);
      const m = sp.material as THREE.SpriteMaterial;
      m.opacity = Math.pow(1 - t, 1.6) * 0.95;
    }
  }

  private updateGridLabels(): void {
    if (this.gridLabels.length === 0) return;
    // в режиме «на Луну» подписи сетки не нужны
    if (this.mode === 'moon') {
      for (const sprite of this.gridLabels) sprite.visible = false;
      return;
    }
    const camDir = this.camera.position.clone().normalize();
    const sub = vec3ToLatLon(camDir);
    const dist = Math.abs(this.camera.position.length());
    const hPerPx = (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * dist) / this.renderer.domElement.clientHeight;
    const h = hPerPx * 13; // спрайт 13 px, текст внутри ~4 px — мелко, как просили
    // прячем подписи, которые наезжают на пересечение «строка меридианов × столбец параллелей»
    const rowLat = THREE.MathUtils.clamp(sub.lat * 0.45, -38, 38);
    const colLon = sub.lon - 46;
    for (const sprite of this.gridLabels) {
      const info = sprite.userData.gridLine as { kind: 'mer' | 'par'; value: number };
      let lat: number;
      let lon: number;
      if (info.kind === 'mer') {
        // ближе к экватору меридианы расходятся — числа не налезают друг на друга
        lat = THREE.MathUtils.clamp(sub.lat * 0.45, -38, 38);
        lon = info.value;
      } else {
        lon = sub.lon - 46;
        lat = info.value;
      }
      const clash = info.kind === 'par'
        ? Math.abs(info.value - rowLat) < 9
        : Math.abs(((info.value - colLon + 540) % 360) - 180) > 172;
      sprite.visible = !clash;
      sprite.position.copy(latLonToVec3(lat, lon, DISPLAY_R * 1.003));
      sprite.scale.set(h * 2, h, 1);
    }
  }

  private updateBursts(dt: number): void {
    if (this.bursts.length === 0) return;
    const uScale = (0.5 * this.renderer.domElement.clientHeight) / Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    for (let b = this.bursts.length - 1; b >= 0; b--) {
      const B = this.bursts[b];
      B.t += dt;
      const n = B.pos.length / 3;
      const k = 1 - Math.min(0.95, B.drag * dt);
      for (let i = 0; i < n; i++) {
        const i3 = i * 3;
        B.vel[i3] = B.vel[i3] * k + B.up.x * B.lift * dt;
        B.vel[i3 + 1] = B.vel[i3 + 1] * k + B.up.y * B.lift * dt;
        B.vel[i3 + 2] = B.vel[i3 + 2] * k + B.up.z * B.lift * dt;
        B.pos[i3] += B.vel[i3] * dt;
        B.pos[i3 + 1] += B.vel[i3 + 1] * dt;
        B.pos[i3 + 2] += B.vel[i3 + 2] * dt;
        B.size[i] += B.growth * dt;
        B.alpha[i] = B.alphaMax * Math.max(0, 1 - B.t / B.maxLife[i]);
      }
      B.geom.attributes.position.needsUpdate = true;
      (B.geom.attributes.aSize as THREE.BufferAttribute).needsUpdate = true;
      (B.geom.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;
      B.mat.uniforms.uScale.value = uScale;
      if (B.t > B.dur) {
        this.scene.remove(B.points);
        B.geom.dispose();
        B.mat.dispose();
        this.bursts.splice(b, 1);
      }
    }
  }

  /** Текстура посылки: картон, скотч, адресная наклейка, штамп и штрихкод */
  private makeParcelTexture(): THREE.CanvasTexture {
    const S = 512;
    const cv = document.createElement('canvas');
    cv.width = S;
    cv.height = S;
    const g = cv.getContext('2d')!;

    // картон
    g.fillStyle = '#c1955f';
    g.fillRect(0, 0, S, S);
    for (let i = 0; i < 2600; i++) {
      const x = Math.random() * S;
      const y = Math.random() * S;
      g.fillStyle = Math.random() > 0.5 ? 'rgba(255,235,200,0.10)' : 'rgba(90,60,30,0.10)';
      g.fillRect(x, y, 2 + Math.random() * 3, 1 + Math.random() * 2);
    }

    // скотч поперёк
    g.fillStyle = 'rgba(238,235,228,0.55)';
    g.fillRect(0, S * 0.42, S, 62);
    g.fillStyle = 'rgba(255,255,255,0.22)';
    g.fillRect(0, S * 0.42 + 6, S, 8);

    // адресная наклейка
    g.fillStyle = '#f6f2e8';
    g.fillRect(54, S * 0.55, 268, 168);
    g.strokeStyle = 'rgba(60,40,20,0.35)';
    g.lineWidth = 3;
    g.strokeRect(54, S * 0.55, 268, 168);
    g.fillStyle = '#3a2a18';
    g.font = 'bold 26px "Segoe UI", Arial, sans-serif';
    g.fillText('КУДА:', 70, S * 0.55 + 40);
    g.font = 'bold 34px "Segoe UI", Arial, sans-serif';
    g.fillText('ГЛОБАЛЬНАЯ', 70, S * 0.55 + 88);
    g.fillText('ДОСТАВКА', 70, S * 0.55 + 126);
    g.font = '600 20px "Segoe UI", Arial, sans-serif';
    g.fillStyle = '#6a4a26';
    g.fillText('ХРУПКОЕ · СТЕКЛО', 70, S * 0.55 + 154);

    // штрихкод
    g.fillStyle = '#1a1208';
    for (let i = 0; i < 44; i++) {
      const w = 2 + (i % 3);
      g.fillRect(56 + i * 5, S * 0.55 + 166, w, 0);
    }

    // штамп
    g.save();
    g.translate(400, 150);
    g.rotate(-0.18);
    g.strokeStyle = 'rgba(170,40,50,0.85)';
    g.lineWidth = 5;
    g.strokeRect(-78, -54, 156, 108);
    g.fillStyle = 'rgba(170,40,50,0.9)';
    g.font = 'bold 30px "Segoe UI", Arial, sans-serif';
    g.textAlign = 'center';
    g.fillText('ПОЧТА', 0, -14);
    g.font = 'bold 22px "Segoe UI", Arial, sans-serif';
    g.fillText('ЭКСПРЕСС', 0, 18);
    g.font = '600 16px "Segoe UI", Arial, sans-serif';
    g.fillText('★ 24 ★', 0, 42);
    g.restore();

    // пара мелких наклеек-треугольников
    g.fillStyle = '#2f8dff';
    g.beginPath();
    g.moveTo(330, 400); g.lineTo(396, 400); g.lineTo(330, 452); g.closePath(); g.fill();
    g.fillStyle = '#ffd54f';
    g.fillRect(340, 460, 60, 30);

    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }

  /** Рисунок компаса для декали на поверхности */
  /** Окружность дальности для 1 км/с: R = v²·sin(2θ)/g */
  private updateRangeRing(): void {
    // пунктирное кольцо дальности убрано по просьбе игрока
    this.rangeRing.visible = false;
    this.rangeLabel.sprite.visible = false;
  }

  /** Перерисовать табличку после смены базы или цели */
  private updateNavPanel(): void {
    if (!this.navPanel || !this.origin || !this.target) return;
    this.navTex?.dispose();
    this.navTex = this.makeNavPanelTexture(this.origin, this.target);
    const mat = this.navPanel.material as THREE.MeshBasicMaterial;
    mat.map = this.navTex;
    mat.needsUpdate = true;
  }

  /** Навигационная табличка на грунте у базы: координаты базы и цели, стрелка на север */
  private makeNavPanelTexture(base: City, target: City): THREE.CanvasTexture {
    const W = 512;
    const H = 268;
    const cv = document.createElement('canvas');
    cv.width = W * 2;
    cv.height = H * 2;
    const g = cv.getContext('2d')!;
    g.scale(2, 2);
    const anyG = g as CanvasRenderingContext2D & { letterSpacing?: string };

    g.fillStyle = 'rgba(8, 9, 13, 0.9)';
    g.fillRect(0, 0, W, H);
    g.strokeStyle = 'rgba(255, 255, 255, 0.16)';
    g.lineWidth = 2;
    g.strokeRect(1, 1, W - 2, H - 2);
    g.fillStyle = 'rgba(244, 196, 122, 0.5)';
    g.fillRect(0, 0, W, 3);

    const serif = '"Segoe UI", Arial, sans-serif';
    const label = (text: string, x: number, y: number): void => {
      g.fillStyle = 'rgba(255, 255, 255, 0.38)';
      g.font = `600 11px ${serif}`;
      anyG.letterSpacing = '2.6px';
      g.fillText(text, x, y);
      anyG.letterSpacing = '0px';
    };
    const value = (text: string, x: number, y: number): void => {
      g.fillStyle = 'rgba(255, 255, 255, 0.94)';
      g.font = `600 21px ${serif}`;
      g.fillText(text, x, y);
    };

    g.textAlign = 'left';
    g.textBaseline = 'alphabetic';
    label('НАВИГАЦИЯ', 22, 32);

    g.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(22, 46);
    g.lineTo(W - 22, 46);
    g.moveTo(352, 46);
    g.lineTo(352, H - 18);
    g.stroke();

    label('БАЗА', 22, 76);
    value(formatCoord(base.lat, base.lon), 22, 104);
    label('ЦЕЛЬ', 22, 146);
    value(formatCoord(target.lat, target.lon), 22, 174);

    g.fillStyle = 'rgba(244, 196, 122, 0.9)';
    g.fillRect(22, 198, 18, 2);
    g.fillStyle = 'rgba(255, 255, 255, 0.32)';
    g.font = `500 12px ${serif}`;
    g.fillText(`${target.name} · ${target.country}`, 48, 204);

    // указатель севера: круг, стрелка вверх, буква N
    const nx = 432;
    g.strokeStyle = 'rgba(255, 255, 255, 0.12)';
    g.lineWidth = 1.5;
    g.beginPath();
    g.arc(nx, 118, 54, 0, Math.PI * 2);
    g.stroke();

    g.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    g.lineWidth = 2.5;
    g.beginPath();
    g.moveTo(nx, 146);
    g.lineTo(nx, 92);
    g.stroke();
    g.fillStyle = '#f4c47a';
    g.beginPath();
    g.moveTo(nx, 74);
    g.lineTo(nx - 11, 94);
    g.lineTo(nx + 11, 94);
    g.closePath();
    g.fill();

    g.textAlign = 'center';
    g.fillStyle = '#f4c47a';
    g.font = `700 26px ${serif}`;
    anyG.letterSpacing = '3px';
    g.fillText('N', nx, 200);
    anyG.letterSpacing = '0px';
    g.textAlign = 'left';

    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    return tex;
  }

  private makeLine(color: number, opacity: number): THREE.Line {
    const geo = new THREE.BufferGeometry();
    const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color, transparent: true, opacity }));
    line.frustumCulled = false;
    return line;
  }

  /** Процедурная текстура металла: плиты, швы, заклёпки, потёртости, ржавые потёки */
  private makeMetalTexture(tone: string, seam: string, wear = 0.5): THREE.CanvasTexture {
    const S = 512;
    const cv = document.createElement('canvas');
    cv.width = S;
    cv.height = S;
    const g = cv.getContext('2d')!;

    g.fillStyle = tone;
    g.fillRect(0, 0, S, S);

    // вертикальный градиент освещения
    const grad = g.createLinearGradient(0, 0, 0, S);
    grad.addColorStop(0, 'rgba(255,255,255,0.10)');
    grad.addColorStop(0.45, 'rgba(255,255,255,0.02)');
    grad.addColorStop(1, 'rgba(0,0,0,0.22)');
    g.fillStyle = grad;
    g.fillRect(0, 0, S, S);

    // шлифовка: тонкие горизонтальные линии
    for (let i = 0; i < 260; i++) {
      const y = Math.random() * S;
      g.strokeStyle = `rgba(255,255,255,${0.015 + Math.random() * 0.03})`;
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(0, y);
      g.lineTo(S, y);
      g.stroke();
    }

    // плиты: сетка швов 128 px
    const cell = 256;
    for (let x = 0; x <= S; x += cell) {
      g.fillStyle = seam;
      g.fillRect(x - 1, 0, 3, S);
      g.fillStyle = 'rgba(255,255,255,0.07)';
      g.fillRect(x + 2, 0, 1, S);
    }
    for (let y = 0; y <= S; y += cell) {
      g.fillStyle = seam;
      g.fillRect(0, y - 1, S, 3);
      g.fillStyle = 'rgba(255,255,255,0.07)';
      g.fillRect(0, y + 2, S, 1);
    }

    // заклёпки по швам
    for (let x = cell; x < S; x += cell) {
      for (let y = 16; y < S; y += 32) {
        g.fillStyle = 'rgba(0,0,0,0.35)';
        g.beginPath();
        g.arc(x + 4, y + 2, 3.2, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = 'rgba(255,255,255,0.28)';
        g.beginPath();
        g.arc(x + 3, y, 2.4, 0, Math.PI * 2);
        g.fill();
      }
    }

    // потёртости и грязь
    for (let i = 0; i < 90 * wear; i++) {
      const x = Math.random() * S;
      const y = Math.random() * S;
      const r = 6 + Math.random() * 34;
      const gr = g.createRadialGradient(x, y, 0, x, y, r);
      gr.addColorStop(0, `rgba(20,16,12,${0.05 + Math.random() * 0.1})`);
      gr.addColorStop(1, 'rgba(20,16,12,0)');
      g.fillStyle = gr;
      g.beginPath();
      g.arc(x, y, r, 0, Math.PI * 2);
      g.fill();
    }

    // ржавые потёки сверху вниз
    for (let i = 0; i < 14 * wear; i++) {
      const x = Math.random() * S;
      const w = 2 + Math.random() * 5;
      const h = 30 + Math.random() * 130;
      const rg = g.createLinearGradient(x, 0, x, h);
      rg.addColorStop(0, `rgba(120,62,28,${0.10 + Math.random() * 0.12})`);
      rg.addColorStop(1, 'rgba(120,62,28,0)');
      g.fillStyle = rg;
      g.fillRect(x, Math.random() * (S - h), w, h);
    }

    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(2, 1);
    tex.anisotropy = 8;
    return tex;
  }

  /** Предупреждающие полосы по кромке площадки */
  private makeHazardTexture(): THREE.CanvasTexture {
    const W = 512;
    const H = 64;
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const g = cv.getContext('2d')!;
    g.fillStyle = '#161616';
    g.fillRect(0, 0, W, H);
    g.fillStyle = '#e0a84c';
    const stripe = 46;
    for (let x = -H; x < W + H; x += stripe * 2) {
      g.beginPath();
      g.moveTo(x, H);
      g.lineTo(x + stripe, H);
      g.lineTo(x + stripe + H, 0);
      g.lineTo(x + H, 0);
      g.closePath();
      g.fill();
    }
    // потёртости
    for (let i = 0; i < 160; i++) {
      g.fillStyle = `rgba(0,0,0,${Math.random() * 0.22})`;
      g.fillRect(Math.random() * W, Math.random() * H, 2 + Math.random() * 9, 1 + Math.random() * 2);
    }
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.repeat.set(14, 1);
    tex.anisotropy = 8;
    return tex;
  }

  private buildLauncher(): void {
    // текстурированный металл: светлая сталь и тёмный корпус
    const steelTex = this.makeMetalTexture('#8d949d', 'rgba(34,38,44,0.6)', 0.55);
    const darkTex = this.makeMetalTexture('#3a3f46', 'rgba(10,12,16,0.72)', 0.85);
    const steel = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: steelTex,
      metalness: 0.42,
      roughness: 0.5,
      emissive: 0x0d1014,
    });
    const dark = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: darkTex,
      metalness: 0.38,
      roughness: 0.66,
      emissive: 0x0b0e12,
    });
    const accent = new THREE.MeshStandardMaterial({ color: 0x2f8dff, metalness: 0.3, roughness: 0.5, emissive: 0x0a2a4a });

    // основание и поворотный круг
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.0024, 0.0026, 0.0007, 28), dark);
    base.position.y = 0.00035;
    this.cannonGroup.add(base);

    const hazardBand = new THREE.Mesh(
      new THREE.CylinderGeometry(0.002536, 0.002592, 0.00018, 64, 1, true),
      new THREE.MeshStandardMaterial({
        map: this.makeHazardTexture(),
        metalness: 0.22,
        roughness: 0.78,
        side: THREE.DoubleSide,
      })
    );
    hazardBand.position.y = 0.000135;
    this.cannonGroup.add(hazardBand);

    const turntable = new THREE.Mesh(new THREE.CylinderGeometry(0.0021, 0.0021, 0.0006, 28), steel);
    turntable.position.y = 0.001;
    this.cannonGroup.add(turntable);



    // поворот по азимуту
    this.barrelPivot.position.y = 0.00125;
    this.cannonGroup.add(this.barrelPivot);
    this.tiltPivot.position.y = 0;
    this.barrelPivot.add(this.tiltPivot);

    // направляющая: две рельсы, лежат вдоль +Z, наклоняются по углу
    const railGeo = new THREE.BoxGeometry(0.00024, 0.00022, 0.0062);
    for (const sx of [-1, 1]) {
      const rail = new THREE.Mesh(railGeo, steel);
      rail.position.set(sx * 0.0007, 0.0002, 0.0028);
      this.tiltPivot.add(rail);
    }
    // шпалы
    const tieGeo = new THREE.BoxGeometry(0.0019, 0.00012, 0.00018);
    for (let i = 0; i < 5; i++) {
      const tie = new THREE.Mesh(tieGeo, dark);
      tie.position.set(0, 0.00006, 0.0004 + i * 0.0012);
      this.tiltPivot.add(tie);
    }
    // задний упор с противовесом
    const stop = new THREE.Mesh(new THREE.BoxGeometry(0.0021, 0.0009, 0.0004), dark);
    stop.position.set(0, 0.00045, -0.00035);
    this.tiltPivot.add(stop);

    // каретка с посылкой на старте рельсы
    const carriage = new THREE.Mesh(new THREE.BoxGeometry(0.0016, 0.0005, 0.0011), accent);
    carriage.position.set(0, 0.00055, 0.0012);
    this.tiltPivot.add(carriage);

    const parcel = new THREE.Mesh(new THREE.BoxGeometry(0.0011, 0.0011, 0.0011), new THREE.MeshBasicMaterial({ map: this.parcelTex }));
    parcel.position.set(0, 0.00125, 0.0012);
    this.tiltPivot.add(parcel);
    this.railParcel = parcel;
    const tape = new THREE.Mesh(new THREE.BoxGeometry(0.00116, 0.00016, 0.00116), new THREE.MeshBasicMaterial({ color: 0xe8e2d6 }));
    tape.position.set(0, 0.00125, 0.0012);
    this.tiltPivot.add(tape);

    // нос направляющей
    const tip = new THREE.Mesh(new THREE.BoxGeometry(0.0020, 0.00016, 0.00022), accent);
    tip.position.set(0, 0.00026, 0.0062);
    this.tiltPivot.add(tip);
  }

  /** Направление пуска в локальной рамке базы (X=east, Y=up, Z=north) */
  private launchDir(): THREE.Vector3 {
    const el = (this.params.elevDeg * Math.PI) / 180;
    const az = (this.params.azDeg * Math.PI) / 180;
    return new THREE.Vector3(Math.cos(el) * Math.sin(az), Math.sin(el), -Math.cos(el) * Math.cos(az)).normalize();
  }

  /** Подпись-спрайт: до двух строк, фиксированный размер в мире (уменьшается с зумом) */
  private makeTextSprite(text: string, hUnits: number, color: string, sub = ''): { sprite: THREE.Sprite; set: (t: string, s2?: string) => void } {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 256;
    const ctx = canvas.getContext('2d')!;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.generateMipmaps = false;
    texture.minFilter = THREE.LinearFilter;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false }));
    sprite.renderOrder = 60;
    sprite.scale.set(hUnits * 2, hUnits, 1);
    const FONT = (size: number) => `600 ${size}px "Segoe UI", Arial, sans-serif`;
    const fit = (str: string, start: number, min: number) => {
      let size = start;
      ctx.font = FONT(size);
      while (ctx.measureText(str).width > 462 && size > min) {
        size -= 2;
        ctx.font = FONT(size);
      }
      return size;
    };
    const draw = (t: string, s2 = sub) => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 14;
      ctx.strokeStyle = 'rgba(2,6,10,0.88)';
      if (s2) {
        fit(t, 78, 30);
        ctx.strokeText(t, 256, 88);
        ctx.fillStyle = color;
        ctx.fillText(t, 256, 88);
        fit(s2, 62, 26);
        ctx.strokeText(s2, 256, 182);
        ctx.fillStyle = 'rgba(226,236,245,0.95)';
        ctx.fillText(s2, 256, 182);
      } else {
        fit(t, 150, 48);
        ctx.strokeText(t, 256, 128);
        ctx.fillStyle = color;
        ctx.fillText(t, 256, 128);
      }
      texture.needsUpdate = true;
    };
    draw(text);
    return { sprite, set: draw };
  }

  /** Процедурная текстура облаков: fBm-шум, покрытие ~40% */
  private makeCloudTexture(): THREE.CanvasTexture {
    const W = 2048;
    const H = 1024;
    const cv = document.createElement('canvas');
    cv.width = W;
    cv.height = H;
    const g = cv.getContext('2d')!;
    const img = g.createImageData(W, H);

    // решётка значений с заворотом по долготе — шва на 180° нет
    const makeGrid = (gx: number, gy: number): Float32Array => {
      const a = new Float32Array(gx * (gy + 1));
      for (let i = 0; i < a.length; i++) a[i] = Math.random();
      return a;
    };
    const sm = (t: number): number => t * t * (3 - 2 * t);
    const sampleGrid = (grid: Float32Array, gx: number, gy: number, u: number, v: number): number => {
      const fx = u * gx;
      const fy = v * gy;
      const x0 = Math.floor(fx) % gx;
      const x1 = (x0 + 1) % gx;
      const y0 = Math.min(gy - 1, Math.floor(fy));
      const y1 = Math.min(gy, y0 + 1);
      const tx = sm(fx - Math.floor(fx));
      const ty = sm(fy - Math.floor(fy));
      return (
        grid[y0 * gx + x0] * (1 - tx) * (1 - ty) +
        grid[y0 * gx + x1] * tx * (1 - ty) +
        grid[y1 * gx + x0] * (1 - tx) * ty +
        grid[y1 * gx + x1] * tx * ty
      );
    };

    // набор октав для fBm
    const oct = [3, 6, 12, 24, 48, 96, 192].map((n) => ({ gx: n, gy: Math.max(1, Math.round(n / 2)) }));
    const grids = oct.map((o) => makeGrid(o.gx, o.gy));
    const warpGrids = [4, 9, 18].map((n) => ({ gx: n, gy: Math.max(1, Math.round(n / 2)), grid: makeGrid(n, Math.max(1, Math.round(n / 2))) }));

    const fbm = (u: number, v: number): number => {
      let f = 0;
      let amp = 0.5;
      let norm = 0;
      for (let i = 0; i < oct.length; i++) {
        f += sampleGrid(grids[i], oct[i].gx, oct[i].gy, u, v) * amp;
        norm += amp;
        amp *= 0.55;
      }
      return f / norm;
    };
    // domain warping — из-за него края становятся рваными и завихрёнными
    const warp = (u: number, v: number): [number, number] => {
      let wx = 0;
      let wy = 0;
      let amp = 0.5;
      for (const w of warpGrids) {
        wx += (sampleGrid(w.grid, w.gx, w.gy, u, v) - 0.5) * amp;
        wy += (sampleGrid(w.grid, w.gx, w.gy, (u + 0.37) % 1, v) - 0.5) * amp;
        amp *= 0.5;
      }
      return [wx * 0.16, wy * 0.16];
    };

    // первый проход: значения шума; второй — порог по процентилям,
    // чтобы покрытие было предсказуемым (~40%)
    const field = new Float32Array(W * H);
    for (let py = 0; py < H; py++) {
      const v = py / H;
      const lat = (0.5 - v) * Math.PI;
      const widen = Math.max(0.3, Math.cos(lat));
      for (let px = 0; px < W; px++) {
        const u = px / W;
        const [wu, wv] = warp((u * widen) % 1, v);
        field[py * W + px] = fbm(((u * widen + wu) % 1 + 1) % 1, Math.min(0.999, Math.max(0.001, v + wv)));
      }
    }
    const sorted = Array.from(field).sort((a, b) => a - b);
    const lo = sorted[Math.floor(sorted.length * 0.52)];
    const hi = sorted[Math.floor(sorted.length * 0.82)];
    for (let i = 0; i < field.length; i++) {
      const a = (field[i] - lo) / (hi - lo);
      const alpha = sm(a < 0 ? 0 : a > 1 ? 1 : a) * 255;
      const j = i * 4;
      img.data[j] = 255;
      img.data[j + 1] = 255;
      img.data[j + 2] = 255;
      img.data[j + 3] = alpha;
    }
    g.putImageData(img, 0, 0);

    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.anisotropy = 8;
    return tex;
  }

  /** Слой облаков над поверхностью */
  private buildClouds(): void {
    this.cloudTex = this.makeCloudTexture();
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: {
        uMap: { value: this.cloudTex },
        uOpacity: { value: 0.75 },
      },
      vertexShader: `
        varying vec2 vUv;
        varying vec3 vN;
        varying vec3 vV;
        void main() {
          vUv = uv;
          vN = normalize(normalMatrix * normal);
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vV = normalize(-mv.xyz);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: `
        uniform sampler2D uMap;
        uniform float uOpacity;
        varying vec2 vUv;
        varying vec3 vN;
        varying vec3 vV;
        void main() {
          float a = texture2D(uMap, vUv).a * uOpacity;
          if (a < 0.004) discard;
          float lit = 0.72 + 0.28 * clamp(dot(normalize(vN), normalize(vV)), 0.0, 1.0);
          gl_FragColor = vec4(vec3(lit), a);
        }
      `,
    });
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(DISPLAY_R * 1.007, 128, 72), mat);
    mesh.visible = false; // облака на Земле отключены по просьбе игрока
    mesh.renderOrder = 15; // после патча карты (10), иначе патч перекрывает облака
    this.scene.add(mesh);
    this.cloudMesh = mesh;
  }

  /** Приборы на поверхности у базы: компас, шкала силы, дуга угла, подписи */
  private buildGauges(): void {
    this.cannonGroup.add(this.gauges);

    // навигационная табличка на грунте у базы
    this.navTex = this.makeNavPanelTexture(this.origin ?? CITIES[0], this.target ?? CITIES[1]);
    const navPanel = new THREE.Mesh(
      new THREE.PlaneGeometry(0.0212, 0.0111),
      new THREE.MeshBasicMaterial({
        map: this.navTex,
        transparent: true,
        depthWrite: false,
        opacity: 0.96,
      })
    );
    // явная ориентация в локальных осях пушки: X→восток, Y→север, норма→вверх
    navPanel.quaternion.setFromRotationMatrix(
      new THREE.Matrix4().makeBasis(
        new THREE.Vector3(1, 0, 0),
        new THREE.Vector3(0, 0, -1),
        new THREE.Vector3(0, 1, 0)
      )
    );
    navPanel.position.set(0, 0.00022, -0.0142);
    navPanel.renderOrder = 20; // выше патча карты (10), ниже подписей (60)
    this.navPanel = navPanel;
    this.gauges.add(navPanel);

    // дуга угла наклона в плоскости пуска + линия горизонта
    this.elevArc = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x6fe3ff }));
    this.barrelPivot.add(this.elevArc);
    this.elevHorizon = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0.0016), new THREE.Vector3(0, 0, 0.0092)]),
      new THREE.LineBasicMaterial({ color: 0x4a7c9a, transparent: true, opacity: 0.85 })
    );
    this.barrelPivot.add(this.elevHorizon);
    this.elevLabel = this.makeTextSprite('0°', 0.0036, '#bfefff');
    this.barrelPivot.add(this.elevLabel.sprite);

    // подпись базы — плоская наклейка на поверхности южнее платформы
    this.baseLabel = this.makeTextSprite('', 0.0040, '#eaf4ff');
    this.baseLabel.sprite.position.set(0, 0.0018, 0.0122);
    this.cannonGroup.add(this.baseLabel.sprite);
  }

  /** Обновление приборов под текущие параметры запуска */
  private updateGauges(): void {
    this.updateRangeRing();
    const el = (this.params.elevDeg * Math.PI) / 180;
    const R = 0.0125;
    const pts: THREE.Vector3[] = [];
    const seg = 24;
    for (let i = 0; i <= seg; i++) {
      const a = (el * i) / seg;
      pts.push(new THREE.Vector3(0, Math.sin(a) * R, Math.cos(a) * R));
    }
    this.elevArc.geometry.dispose();
    this.elevArc.geometry = new THREE.BufferGeometry().setFromPoints(pts);

    const mid = el / 2;
    // подпись — сбоку от дуги (в стороне от ствола и от баннера сверху)
    // подпись — вплотную к дуге угла, чуть в стороне от линии
    this.elevLabel.sprite.position.set(-0.0058, Math.sin(mid) * R * 1.06, Math.cos(mid) * R * 1.06);
    // одна строка: угол · направление · расчётная дальность
    const elRad = (this.params.elevDeg * Math.PI) / 180;
    const vMs = this.params.speed * 1000;
    const rangeKm = Math.max(0, (vMs * vMs * Math.sin(2 * elRad)) / 9.80665 / 1000);
    const rangeText = rangeKm >= 1000 ? `${(rangeKm / 1000).toFixed(1)} тыс. км` : `${Math.round(rangeKm)} км`;
    this.elevLabel.set(
      `${this.params.elevDeg.toFixed(0)}° · ${this.params.azDeg.toFixed(0)}° · ${rangeText}`
    );

  }

  private buildTargetMarker(): void {
    // освобождаем геометрию/текстуры прошлой цели
    for (const child of this.targetMarker.children) {
      const mesh = child as THREE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mat = mesh.material as THREE.MeshBasicMaterial | undefined;
      if (mat) {
        if (mat.map) mat.map.dispose();
        mat.dispose();
      }
    }
    this.targetMarker.clear();
    this.targetGhost = null;
    const moonGoal = this.target!.name === 'Луна';
    const { up, east, north } = localFrame(this.target!.lat, this.target!.lon);
    const pos = moonGoal
      ? // точка доставки — ближняя к Земле точка лунной поверхности
        MOON_DIR.clone().multiplyScalar(MOON_DIST_KM * KM - MOON_RADIUS_KM * KM * 0.94)
      : latLonToVec3(this.target!.lat, this.target!.lon, DISPLAY_R * 1.0005);
    this.targetMarker.position.copy(pos);
    // у Луны метка крупнее и ориентирована по направлению на Землю,
    // иначе кольца встают «ребром» и шпилька торчит сквозь шар
    const markScale = moonGoal ? 3.4 : 1;
    this.targetMarker.scale.setScalar(markScale);
    if (moonGoal) {
      const mUp = MOON_DIR.clone().normalize();
      const mEast = new THREE.Vector3().crossVectors(mUp, new THREE.Vector3(0, 1, 0)).normalize();
      const mNorth = new THREE.Vector3().crossVectors(mUp, mEast).normalize();
      this.targetMarker.quaternion.setFromRotationMatrix(
        new THREE.Matrix4().makeBasis(mEast, mUp, mNorth.negate())
      );
    } else {
      this.targetMarker.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(east, up, north.clone().negate()));
    }

    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(0.0125, 0.0014, 8, 40),
      new THREE.MeshBasicMaterial({ color: 0xff4d5e, transparent: true, opacity: 0.95 })
    );
    ring.visible = false; // кольца у мишени убраны — остаётся столбик
    this.targetMarker.add(ring);

    const circle2 = new THREE.Mesh(
      new THREE.TorusGeometry(0.006, 0.0009, 8, 32),
      new THREE.MeshBasicMaterial({ color: 0xff4d5e, transparent: true, opacity: 0.6 })
    );
    circle2.visible = false;
    this.targetMarker.add(circle2);

    if (!moonGoal) {
      const pin = new THREE.Mesh(new THREE.CylinderGeometry(0.0009, 0.0009, 0.022, 8), new THREE.MeshBasicMaterial({ color: 0xff4d5e }));
      pin.position.y = 0.011;
      this.targetMarker.add(pin);
    }

    // «рентген»: те же кольца и шпилька без проверки глубины — цель видна, когда она за горизонтом
    const ghost = new THREE.Group();
    ghost.renderOrder = 95;
    const gRing = new THREE.Mesh(
      new THREE.TorusGeometry(0.0125, 0.0009, 8, 40),
      new THREE.MeshBasicMaterial({ color: 0xff5566, transparent: true, opacity: 0.5, depthTest: false })
    );
    gRing.rotation.x = Math.PI / 2;
    gRing.renderOrder = 95;
    ghost.add(gRing);
    const gPin = new THREE.Mesh(
      new THREE.CylinderGeometry(0.0005, 0.0005, 0.02, 6),
      new THREE.MeshBasicMaterial({ color: 0xff8a95, transparent: true, opacity: 0.5, depthTest: false })
    );
    gPin.position.y = 0.01;
    gPin.renderOrder = 95;
    ghost.add(gPin);
    if (!moonGoal) {
      this.targetMarker.add(ghost);
      this.targetGhost = ghost;
    }

    // подпись цели: город (страна), наклейка на поверхности
    const nameLabel = this.makeTextSprite(this.target!.name, 0.0055, '#ffd9dd', this.target!.country);
    nameLabel.sprite.position.set(0, moonGoal ? 0.018 : 0.0018, moonGoal ? 0 : 0.0122);
    this.targetMarker.add(nameLabel.sprite);

    this.targetMarker.visible = true;
  }

  // ---------- загрузка и позиционирование ----------

  async loadWorld(): Promise<void> {
    try {
      // быстрый черновик (зум 2, 16 тайлов) — сразу видно планету
      const quick = await compositeWorld(2, this.onWorldProgress);
      this.buildGlobe(quick);
      releaseTileImages();
      // постоянная текстура глобуса: зум 3 = 2048×2048 (16 МБ RGBA вместо 67 МБ у зума 4)
      const detailed = await compositeWorld(3, this.onWorldProgress).catch((e) => {
        console.warn('world z3 failed, остаёмся на z2', e);
        return null;
      });
      if (detailed) {
        this.buildGlobe(detailed);
        releaseTileImages();
      }
      this.setPhase('setup');
    } catch (e) {
      this.onError?.('Не удалось загрузить спутниковые снимки: ' + (e as Error).message);
      this.setPhase('setup');
    }
  }

  async setLocation(origin: City, target: City): Promise<void> {
    this.origin = origin;
    this.target = target;
    this.result = null;
    this.updateNavPanel();
    this.timeScale = 1;

    this.hideResultVisuals();

    const pos = latLonToVec3(origin.lat, origin.lon, DISPLAY_R * 1.0005);
    const { up, east, north } = localFrame(origin.lat, origin.lon);
    this.camera.up.copy(up);
    this.controls.target.copy(pos);
    this.cannonGroup.position.copy(pos);
    this.cannonGroup.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(east, up, north.clone().negate()));
    this.cannonGroup.visible = true;
    this.baseLabel.set(origin.name);

    this.buildTargetMarker();
    // ствол на старте смотрит на север, а не на цель: наводку игрок делает сам
    this.params.azDeg = 0;
    this.updateCannonOrientation();

    const pose = this.aimCameraPose();
    this.controls.target.copy(pose.target);
    this.camera.position.copy(pose.pos);
    this.controls.enabled = true;
    this.controls.update();

    this.setPhase('aim');

    this.updateDetailLevels(true);
  }

  private clearPatches(): void {
    for (const levels of this.detailLevels.values()) {
      for (const lv of levels.values()) {
        this.scene.remove(lv.mesh);
        lv.mesh.geometry.dispose();
        (lv.mesh.material as THREE.Material).dispose();
      }
    }
    this.detailLevels.clear();
  }

  /** Зум тайлов, при котором пиксель карты ≈ пикселю экрана (чем ближе камера, тем детальнее) */
  private desiredZoom(lat: number, camDist: number): number {
    const h = this.renderer.domElement.clientHeight || 600;
    const cosLat = Math.max(0.15, Math.cos((lat * Math.PI) / 180));
    const raw = Math.log2((0.0395 * cosLat * h) / Math.max(camDist, 0.002));
    // патч карты в 3 раза шире по радиусу при том же размере канваса:
    // зум ниже на log2(3) ≈ 1.58 — «среднее качество» на большую площадь
    return THREE.MathUtils.clamp(Math.round(raw - 1.58), 4, 11);
  }

  /** Подобрать уровень детализации под масштаб (LOD) */
  private updateDetailLevels(force = false): void {
    const now = performance.now();
    if (!force && now - this.lastDetailScan < 300) return;
    this.lastDetailScan = now;
    for (const city of [this.origin, this.target, this.impactCity]) {
      if (!city) continue;
      const dist = this.camera.position.distanceTo(latLonToVec3(city.lat, city.lon, DISPLAY_R));
      if (dist > 0.9) {
        this.setCityPatchVisible(city, false);
        continue;
      }
      this.setCityPatchVisible(city, true);
      void this.ensurePatch(city, this.desiredZoom(city.lat, dist));
    }
  }

  private async ensurePatch(city: City, zoom: number): Promise<void> {
    let levels = this.detailLevels.get(city.name);
    if (!levels) {
      levels = new Map<number, DetailLevel>();
      this.detailLevels.set(city.name, levels);
    }
    const hit = levels.get(zoom);
    if (hit) {
      hit.usedAt = performance.now();
      hit.mesh.visible = true;
      this.pruneCity(city);
      return;
    }
    const busyKey = `${city.name}:${zoom}`;
    if (this.detailBusy.has(busyKey)) return;
    this.detailBusy.add(busyKey);
    try {
      // ~4 тайла по стороне независимо от зума: канвас не больше 1280px
      const halfSpan = 720 / Math.pow(2, zoom);
      const layer = await compositeRegion(zoom, { lat: city.lat, lon: city.lon }, halfSpan, this.onRegionProgress, false);
      releaseTileImages();
      featherTexture(layer.texture, layer.canvas, 260);
      const radius = DISPLAY_R * (1.0002 + zoom * 0.00001);
      const geo = buildPatchGeometry(radius, layer, halfSpan * 2, halfSpan * 2, { lat: city.lat, lon: city.lon }, 96);
      const mat = new THREE.MeshBasicMaterial({
        map: layer.texture,
        transparent: true,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.renderOrder = 2 + zoom;
      this.scene.add(mesh);
      levels.set(zoom, { mesh, zoom, usedAt: performance.now() });
      this.pruneCity(city);
    } catch (e) {
      console.warn('detail patch failed', city.name, zoom, e);
    } finally {
      this.detailBusy.delete(busyKey);
    }
  }

  /** держим не больше двух уровней на город, остальное выгружаем */
  private pruneCity(city: City): void {
    const levels = this.detailLevels.get(city.name);
    if (!levels) return;
    const sorted = [...levels.values()].sort((a, b) => b.usedAt - a.usedAt);
    for (const lv of sorted.slice(2)) {
      this.scene.remove(lv.mesh);
      lv.mesh.geometry.dispose();
      (lv.mesh.material as THREE.Material).dispose();
      levels.delete(lv.zoom);
    }
  }

  private setCityPatchVisible(city: City, visible: boolean): void {
    const levels = this.detailLevels.get(city.name);
    if (!levels) return;
    for (const lv of levels.values()) lv.mesh.visible = visible;
  }

  // ---------- раунд доставок ----------

  /** Старт раунда: «разбрасывание» (5 городов) или «гольф» (одна цель, удары с места падения) */
  async startRound(base: City, mode: GameMode): Promise<void> {
    this.mode = mode;
    this.rows = [];
    this.deliveryIndex = 0;
    this.golfAttempt = 0;
    this.golfDone = false;
    const pool = shuffle(CITIES.filter((c) => c.name !== base.name));
    // пять посылок в раунде: каждая дальше предыдущей, пятая — Луна
    if (mode === 'golf') {
      this.deliveryTargets = [pool[0]];
      await this.setLocation(base, this.deliveryTargets[0]);
      this.onMessage?.(`Гольф: цель ${this.deliveryTargets[0].name} (${this.deliveryTargets[0].country}) · ${formatCoord(this.deliveryTargets[0].lat, this.deliveryTargets[0].lon)}`, 1, GOLF_MAX_SHOTS);
      return;
    }

    const bands: [number, number][] = [
      [300, 2500],
      [2500, 6500],
      [6500, 12000],
      [12000, 17000],
      [15000, 20000],
    ];
    const all = shuffle(CITIES.filter((c) => c.name !== base.name));
    const picked: City[] = [];
    for (const [dMin, dMax] of bands) {
      const fit = all.filter(
        (c) =>
          !picked.includes(c) &&
          distanceKm({ lat: base.lat, lon: base.lon }, { lat: c.lat, lon: c.lon }) >= dMin &&
          distanceKm({ lat: base.lat, lon: base.lon }, { lat: c.lat, lon: c.lon }) <= dMax
      );
      const cand = fit.length > 0 ? fit[0] : all.find((c) => !picked.includes(c));
      if (cand) picked.push(cand);
    }
    this.deliveryTargets = picked.slice(0, SCATTER_PARCELS);
    await this.setLocation(base, this.deliveryTargets[0]);
    this.onMessage?.(`Следующая посылка: ${this.deliveryTargets[0].name} (${this.deliveryTargets[0].country}) · ${formatCoord(this.deliveryTargets[0].lat, this.deliveryTargets[0].lon)}`, 1, this.deliveryTargets.length);
  }

  /** Перейти к следующей посылке или закончить раунд */
  private nextDelivery(): void {
    this.idealLine.visible = false;
    this.impactMarker.visible = false;
    this.actualTrail.visible = false;
    this.projectile.visible = false;
    this.missLine.visible = false;
    this.missLabel.sprite.visible = false;
    this.deliveryFocus = null;

    const next = this.deliveryIndex + 1;
    if (next >= this.deliveryTargets.length) {
      this.setPhase('result');
      this.onRoundEnd?.(this.rows, this.totalScore());
      return;
    }
    this.deliveryIndex = next;
    if (this.mode === 'moon') {
      const moonCity = this.deliveryTargets[next];
      const nextBase = this.moonBases[next] ?? this.moonBases[0];
      void this.setLocation(nextBase, moonCity).then(() => {
        this.params.azDeg = 0;
        this.updateCannonOrientation();
        if (this.origin) this.camera.up.copy(localFrame(this.origin.lat, this.origin.lon).up);
        const pose = this.aimCameraPose();
        this.controls.target.copy(pose.target);
        this.camera.position.copy(pose.pos);
        this.controls.update();
        this.updateDetailLevels(true);
        this.setPhase('aim');
        this.onMessage?.(`На Луну: старт ${nextBase.name} · цель Луна`, next + 1, SCATTER_PARCELS);
      });
      return;
    }
    const city = this.deliveryTargets[next];
    this.target = city;
    this.buildTargetMarker();
    this.params.azDeg = 0;
    this.updateCannonOrientation();
    // после полёта «верх» камеры остался от снаряда — возвращаем вертикаль базы
    if (this.origin) this.camera.up.copy(localFrame(this.origin.lat, this.origin.lon).up);
    // и ставим камеру ровно в позу наводки: иначе она остаётся там, где её бросил
    // предыдущий кадр (между точкой падения и целью) — «случайное место»
    const pose = this.aimCameraPose();
    this.controls.target.copy(pose.target);
    this.camera.position.copy(pose.pos);
    this.controls.update();
    this.updateDetailLevels(true);
    this.setPhase('aim');
    this.onMessage?.(`Следующая посылка: ${city.name} (${city.country}) · ${formatCoord(city.lat, city.lon)}`, next + 1, this.deliveryTargets.length);
  }

  totalScore(): number {
    return this.rows.reduce((s, r) => s + r.score, 0);
  }

  getRoundInfo() {
    return {
      index: this.mode === 'golf' ? this.golfAttempt : this.deliveryIndex,
      total: this.mode === 'golf' ? GOLF_MAX_SHOTS : this.deliveryTargets.length,
      rows: this.rows,
      score: this.totalScore(),
      mode: this.mode,
    };
  }

  setParams(params: ShotParams): void {
    this.params = {
      speed: THREE.MathUtils.clamp(params.speed, 1, 12),
      elevDeg: THREE.MathUtils.clamp(params.elevDeg, 0, 89),
      azDeg: THREE.MathUtils.clamp(params.azDeg, -180, 180),
    };
    this.updateCannonOrientation();
  }

  getParams(): ShotParams {
    return this.params;
  }

  /** Кнопка в модалке результата: следующая посылка (разбрасывание) или следующий удар (гольф) */
  nextFromModal(): void {
    if (this.mode === 'golf') {
      if (this.golfDone) {
        this.finishRound();
        return;
      }
      void this.golfNextShot();
      return;
    }
    if (this.rows.length >= this.deliveryTargets.length) {
      this.finishRound();
      return;
    }
    this.nextDelivery();
  }

  /** Гольф: новая точка старта — место падения прошлой посылки */
  private async golfNextShot(): Promise<void> {
    const ll = this.result?.flight.impactLatLon;
    if (!ll || !this.target) return;
    const spot: City = {
      name: `Точка ${this.golfAttempt}`,
      country: 'место падения',
      lat: ll.lat,
      lon: ll.lon,
    };
    this.hideResultVisuals();
    this.missLine.visible = false;
    this.missLabel.sprite.visible = false;
    this.deliveryFocus = null;
    await this.setLocation(spot, this.target);
    this.params.azDeg = 0;
    this.updateCannonOrientation();
    if (this.origin) this.camera.up.copy(localFrame(this.origin.lat, this.origin.lon).up);
    const pose = this.aimCameraPose();
    this.controls.target.copy(pose.target);
    this.camera.position.copy(pose.pos);
    this.controls.update();
    this.setPhase('aim');
    this.onMessage?.(
      `Удар ${this.golfAttempt + 1}/${GOLF_MAX_SHOTS} · цель ${this.target.name} (${this.target.country})`,
      this.golfAttempt + 1,
      GOLF_MAX_SHOTS
    );
  }

  /** Завершить раунд досрочно и показать таблицу */
  finishRound(): void {
    if (this.phase === 'result') return;
    this.animating = false;
    this.setPhase('result');
    this.onRoundEnd?.(this.rows, this.totalScore());
  }

  /** Камера сейчас рядом с пушкой (для кнопки привязки к направлению) */
  isNearBase(radius = 0.06): boolean {
    return this.camera.position.distanceTo(this.cannonGroup.position) < radius;
  }

  /** Включить/выключить привязку камеры к направлению ствола */
  setAzLink(on: boolean): void {
    this.azLinked = on;
    if (!on) {
      // снимаем привязку — возвращаем точку вращения на пушку
      if (this.origin) {
        const { up } = localFrame(this.origin.lat, this.origin.lon);
        this.camera.up.copy(up);
        this.aimFocus = 'base';
        this.controls.target.copy(this.cannonGroup.position);
        this.camera.lookAt(this.controls.target);
        this.controls.update();
      }
      return;
    }
    // запоминаем текущее удаление и угол — камера не должна прыгать ближе
    const base = this.cannonGroup.position;
    const off = this.camera.position.clone().sub(base);
    const d = off.length();
    if (d > 1e-4 && this.origin) {
      const { up } = localFrame(this.origin.lat, this.origin.lon);
      this.azLinkDist = d;
      this.azLinkEl = THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(off.dot(up) / d, -1, 1)), 0.1, 1.2);
    }
    this.applyAzLinkedPose();
  }

  /** Камера стоит за орудием и смотрит строго по направлению выстрела */
  private applyAzLinkedPose(): void {
    if (!this.origin) return;
    const { up, east, north } = localFrame(this.origin.lat, this.origin.lon);
    const az = (this.params.azDeg * Math.PI) / 180;
    const horiz = north
      .clone()
      .multiplyScalar(Math.cos(az))
      .addScaledVector(east, Math.sin(az))
      .normalize();
    const base = this.cannonGroup.position;
    // берём текущие удаление и высоту камеры: колесо мыши и правка угла
    // не должны «сбрасывать» кадр, привязка управляет только азимутом
    const cur = this.camera.position.clone().sub(base);
    const curLen = cur.length();
    const d = curLen > 1e-4 ? curLen : this.azLinkDist;
    const el = curLen > 1e-4
      ? THREE.MathUtils.clamp(Math.asin(THREE.MathUtils.clamp(cur.dot(up) / curLen, -1, 1)), 0.05, 1.25)
      : this.azLinkEl;
    this.camera.up.copy(up);
    this.camera
      .position.copy(base)
      .addScaledVector(horiz, -d * Math.cos(el))
      .addScaledVector(up, d * Math.sin(el));
    this.controls.target.copy(base).addScaledVector(horiz, d * 0.55);
    this.camera.lookAt(this.controls.target);
    this.camera.updateMatrixWorld();
  }

  /** Ракурсы кинематографичного показа места падения */
  private cinematicPose(idx: number): { pos: THREE.Vector3; target: THREE.Vector3; up: THREE.Vector3 } | null {
    const rawImpact = this.result?.flight.impact;
    if (!rawImpact || !this.target) return null;
    const impact = rawImpact.clone().multiplyScalar(KM);
    const tgt = latLonToVec3(this.target.lat, this.target.lon, DISPLAY_R * 1.0005);
    const upI = impact.clone().normalize();
    const upT = tgt.clone().normalize();
    const sep = impact.distanceTo(tgt);
    const perp = new THREE.Vector3().crossVectors(impact.clone().sub(tgt), upI);
    if (perp.lengthSq() < 1e-12) perp.copy(new THREE.Vector3().crossVectors(upI, new THREE.Vector3(0, 1, 0)));
    perp.normalize();

    if (idx % 3 === 0) {
      // вид сверху над местом падения (~60 км), «верх» — касательный север
      const northI = new THREE.Vector3(0, 1, 0).sub(upI.clone().multiplyScalar(upI.dot(new THREE.Vector3(0, 1, 0))));
      if (northI.lengthSq() < 1e-8) northI.copy(perp);
      northI.normalize();
      return { pos: impact.clone().addScaledVector(upI, 0.0098), target: impact, up: northI };
    }

    if (idx % 3 === 2) {
      // вид сбоку: в кадре и точка старта, и цель
      const start = this.cannonGroup.position;
      const midBT = start.clone().add(tgt).multiplyScalar(0.5);
      const midUp = midBT.clone().normalize();
      const chord = start.clone().sub(tgt);
      const sideDir = new THREE.Vector3().crossVectors(chord, midUp);
      if (sideDir.lengthSq() < 1e-12) sideDir.copy(perp);
      sideDir.normalize();
      // при большом разбросе показываем весь шар с линиями — так ничего не «улетает»
      if (chord.length() > 0.15) {
        const upBase = this.origin ? localFrame(this.origin.lat, this.origin.lon).up : new THREE.Vector3(0, 1, 0);
        return {
          pos: upBase.clone().multiplyScalar(1.85).addScaledVector(sideDir, 0.55),
          target: new THREE.Vector3(0, 0, 0),
          up: upBase,
        };
      }
      const dist = Math.max(chord.length() * 1.15, 0.04);
      return {
        pos: midBT.addScaledVector(sideDir, dist * 0.85).addScaledVector(midUp, dist * 0.38),
        target: midBT,
        up: midUp,
      };
    }

    // если посылка легла рядом с целью — кружим камеру вокруг города,
    // иначе смотрим на трассу из-за цели
    if (sep < DISPLAY_R * 0.05) {
      const fr = localFrame(this.target.lat, this.target.lon);
      const ang = performance.now() / 1000 * 0.6;
      const d = 0.05;
      const el = 0.5;
      return {
        pos: tgt.clone()
          .addScaledVector(fr.north, Math.cos(ang) * d * Math.cos(el))
          .addScaledVector(fr.east, Math.sin(ang) * d * Math.cos(el))
          .addScaledVector(fr.up, d * Math.sin(el)),
        target: tgt,
        up: fr.up,
      };
    }

    // при большом промахе — общий план со стороны цели, иначе смотрим трассу
    if (sep > 0.15) {
      return {
        pos: upT.clone().multiplyScalar(1.85).addScaledVector(perp, 0.55),
        target: new THREE.Vector3(0, 0, 0),
        up: upT,
      };
    }
    const mid = impact.clone().add(tgt).multiplyScalar(0.5);
    const back = tgt.clone().sub(mid).normalize();
    if (back.lengthSq() < 1e-9) back.copy(perp);
    const dist = Math.max(sep * 1.2, 0.045);
    return {
      pos: tgt.clone().addScaledVector(back, dist).addScaledVector(upT, dist * 0.55),
      target: mid,
      up: upT,
    };
  }

  /** Камера остаётся на своей сфере вокруг пушки, но разворачивается так,
   *  чтобы цель попала в кадр: встаём по той же орбите с противоположной стороны */
  lookAtTarget(): void {
    if (!this.target || !this.origin) return;
    const { up } = localFrame(this.origin.lat, this.origin.lon);
    const base = this.cannonGroup.position;
    const tgt = latLonToVec3(this.target.lat, this.target.lon, DISPLAY_R * 1.0005);
    const d = this.camera.position.distanceTo(base);
    const el = THREE.MathUtils.clamp(
      Math.asin(THREE.MathUtils.clamp(this.camera.position.clone().sub(base).normalize().dot(up), -1, 1)),
      THREE.MathUtils.degToRad(12),
      THREE.MathUtils.degToRad(82)
    );
    const toTgt = tgt.clone().sub(base);
    const horiz = toTgt.clone().addScaledVector(up, -toTgt.dot(up));
    if (horiz.lengthSq() < 1e-9) return;
    horiz.normalize();
    this.aimFocus = 'base';
    this.deliveryFocus = null;
    this.camera.up.copy(up);
    this.camera
      .position.copy(base)
      .addScaledVector(horiz, -d * Math.cos(el))
      .addScaledVector(up, d * Math.sin(el));
    this.controls.target.copy(base);
    this.camera.lookAt(base);
    this.controls.update();
  }

  /** Переехать камерой к цели (кнопка у названия получателя) */
  focusTarget(): void {
    if (!this.target) return;
    if (this.target.name === 'Луна') {
      // летим к самой Луне, а не к её «проекции» на Землю
      const moonPos = MOON_DIR.clone().multiplyScalar(MOON_DIST_KM * KM);
      const rMoon = MOON_RADIUS_KM * KM;
      const dir = MOON_DIR.clone().normalize();
      this.aimFocus = 'target';
      this.deliveryFocus = null;
      this.camera.up.set(0, 1, 0);
      this.controls.target.copy(moonPos);
      this.camera
        .position.copy(moonPos)
        .addScaledVector(dir, rMoon * 3.2)
        .addScaledVector(new THREE.Vector3(0, 1, 0), rMoon * 1.1);
      this.camera.lookAt(moonPos);
      this.controls.update();
      return;
    }
    const pos = latLonToVec3(this.target.lat, this.target.lon, DISPLAY_R * 1.0005);
    const { up, east, north } = localFrame(this.target.lat, this.target.lon);
    const el = Math.PI / 6;
    const az = Math.PI;
    const dir = north
      .clone()
      .multiplyScalar(Math.cos(az))
      .addScaledVector(east, Math.sin(az))
      .multiplyScalar(Math.cos(el))
      .addScaledVector(up, Math.sin(el));
    this.aimFocus = 'target';
    this.deliveryFocus = null;
    this.camera.up.copy(up);
    this.controls.target.copy(pos);
    this.camera.position.copy(pos).addScaledVector(dir, AIM_CAM_DIST);
    this.controls.update();
  }

  /** Вернуть камеру к точке старта (базе) */
  focusBase(): void {
    this.aimFocus = 'base';
    this.deliveryFocus = null;
    this.focusingBase = true;
    // возвращаем и «верх» камеры к местной вертикали базы: после полёта он остаётся
    // привязанным к вертикали снаряда, из-за этого горизонт был завален
    if (this.origin) this.camera.up.copy(localFrame(this.origin.lat, this.origin.lon).up);
  }

  setFlightCamMode(mode: 'side' | 'far' | 'parcel' | 'launch' | 'finish'): void {
    this.flightCamMode = mode;
    this.userOrbitUntil = 0;
    this.onCamMode?.(mode);
  }

  setTimeScale(scale: number): void {
    this.timeScale = scale;
  }

  private updateCannonOrientation(): void {
    const el = (this.params.elevDeg * Math.PI) / 180;
    const az = (this.params.azDeg * Math.PI) / 180;
    // поворот по азимуту вокруг местной вертикали, затем наклон направляющей
    this.barrelPivot.rotation.set(0, Math.PI - az, 0);
    this.tiltPivot.rotation.set(-el, 0, 0);

    const dir = this.launchDir();
    const tipPoint = dir.clone().multiplyScalar(0.0065);
    this.aimRay.geometry.setFromPoints([tipPoint, dir.clone().multiplyScalar(0.042)]);
    this.aimRay.visible = this.phase === 'aim';
    if (this.aimRay.parent !== this.cannonGroup) this.cannonGroup.add(this.aimRay);

    // приборы показываем только на наводке
    const show = this.phase === 'aim';
    this.gauges.visible = show;
    this.elevArc.visible = show;
    this.elevHorizon.visible = show;
    this.elevLabel.sprite.visible = show;
    this.baseLabel.sprite.visible = show;
    this.updateGauges();
  }

  // ---------- выстрел ----------

  fire(): void {
    if (!this.origin || !this.target) return;
    if (this.phase !== 'aim') return;

    const originLL: LatLon = { lat: this.origin.lat, lon: this.origin.lon };
    const targetLL: LatLon = { lat: this.target.lat, lon: this.target.lon };

    // к Луне дистанции другие: путь до 1.5 расстояний Земля—Луна и запас по времени
    const moonShot = this.target?.name === 'Луна';
    const shot = simulateShot(originLL, targetLL, { ...this.params }, 'full', MOON_POS_KM, {
      maxPathKm: moonShot ? MOON_DIST_KM * 1.5 : undefined,
      maxT: moonShot ? 6 * 24 * 3600 : undefined,
    });
    this.result = shot;

    this.flightPoints = shot.flight.points.map((p) => {
      const v = p.clone().multiplyScalar(KM);
      // поднимаем на ~1.5 км над поверхностью: иначе линия совпадает по глубине с шаром
      if (v.length() < DISPLAY_R * 1.02) v.setLength(Math.max(v.length(), DISPLAY_R * 1.00024));
      return v;
    });
    this.flightTimes = shot.flight.times;
    this.flightPaths = shot.flight.paths;

    this.actualTrailGeom.setFromPoints(this.flightPoints);
    this.actualTrail.visible = true;
    this.actualTrailGeom.setDrawRange(0, 1);

    this.flightT = 0;
    this.flightEndT = shot.flight.tImpact;
    // подгоняем скорость воспроизведения: любой полёт проигрывается за ~25 с при ×1
    this.playRate = Math.max(BASE_RATE, shot.flight.tImpact / 25);

    this.projectile.visible = true;
    this.projectile.rotation.set(0, 0, 0);
    this.projectile.position.copy(this.flightPoints[0]);
    this.launchAnimAt = performance.now();
    this.aimRay.visible = false;
    this.impactMarker.visible = false;

    this.flightCamMode = 'side';
    this.launchHold = 1.1;
    this.animating = true;
    this.userOrbitUntil = 0;
    this.setPhase('flight');
  }

  private finishFlight(): void {
    this.animating = false;
    this.projectile.visible = false;
    if (this.result && this.result.flight.outcome === 'impact' && this.flightPoints.length > 1) {
      this.landingDust(this.flightPoints[this.flightPoints.length - 1]);
      // в видах со старта/финиша камеру не перехватываем — пусть остаётся на месте
      if (this.flightCamMode === 'side' || this.flightCamMode === 'parcel') this.landHold = 1.2;
    }
    if (!this.result || !this.target || !this.origin) return;

    // идеальная баллистика
    let ideal = solveIdeal(
      { lat: this.origin.lat, lon: this.origin.lon },
      { lat: this.target.lat, lon: this.target.lon },
      { minSpeed: 0.5, maxSpeed: 12 }
    );
    // для Луны «идеальная» — транслунная траектория к самому спутнику,
    // иначе пунктир уходил в точку на Земле
    if (this.target.name === 'Луна') {
      // подбираем транслунную инъекцию: скан скорости при азимуте на Луну,
      // критерий — минимальное сближение с Луной
      const azMoon = bearingDeg(
        { lat: this.origin.lat, lon: this.origin.lon },
        { lat: this.target.lat, lon: this.target.lon }
      );
      let best: typeof ideal | null = null;
      let bestDist = Infinity;
      for (let v = 10.5; v <= 11.6; v += 0.15) {
        for (const el of [30, 40, 50]) {
          const cand = simulateShot(
            { lat: this.origin.lat, lon: this.origin.lon },
            { lat: this.target.lat, lon: this.target.lon },
            { speed: v, elevDeg: el, azDeg: azMoon },
            'fast',
            MOON_POS_KM,
            { maxPathKm: MOON_DIST_KM * 1.5, maxT: 6 * 24 * 3600 }
          );
          if (cand.flight.moonDistKm < bestDist) {
            bestDist = cand.flight.moonDistKm;
            best = cand;
          }
        }
      }
      if (best) ideal = best;
    }

    if (ideal.flight.points.length > 1) {
      this.idealLine.geometry.dispose();
      this.idealLine.geometry = new THREE.BufferGeometry().setFromPoints(ideal.flight.points.map((p) => p.clone().multiplyScalar(KM)));
      this.idealLine.material = new THREE.LineDashedMaterial({
        color: 0x64f0a0,
        dashSize: 0.006,
        gapSize: 0.004,
        transparent: true,
        opacity: 0.9,
      });
      this.idealLine.computeLineDistances();
      this.idealLine.visible = true;
    }

    // точка падения
    if (this.result.flight.impact && this.result.flight.impactLatLon) {
      const ll = this.result.flight.impactLatLon;
      const frame = localFrame(ll.lat, ll.lon);
      const p = this.result.flight.impact.clone().multiplyScalar(KM);
      this.impactMarker.clear();
      this.impactMarker.position.copy(p.clone().multiplyScalar(1.0002));
      this.impactMarker.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(frame.east, frame.up, frame.north.clone().negate()));
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.004, 0.007, 32),
        new THREE.MeshBasicMaterial({ color: 0xffc447, transparent: true, opacity: 0.9, side: THREE.DoubleSide })
      );
      ring.rotation.x = -Math.PI / 2;
      this.impactMarker.add(ring);
      const burst = new THREE.Mesh(
        new THREE.RingGeometry(0.007, 0.0105, 32),
        new THREE.MeshBasicMaterial({ color: 0xff7a3d, transparent: true, opacity: 0.5, side: THREE.DoubleSide })
      );
      burst.rotation.x = -Math.PI / 2;
      this.impactMarker.add(burst);
      this.impactMarker.visible = true;
    }

    // итоговая строка раунда
    const dist = distanceKm(
      { lat: this.origin.lat, lon: this.origin.lon },
      { lat: this.target.lat, lon: this.target.lon }
    );
    // на 5-м уровне считаем не промах по поверхности, а сближение с Луной
    const moon = this.target.name === 'Луна';
    const missKm = moon
      ? Math.max(0, this.result.flight.moonDistKm - MOON_RADIUS_KM)
      : this.result.missKm;
    // к Луне траектория всегда «escapes» — валидной считаем её по пути, а не по исходу
    const validShot = moon
      ? this.result.flight.pathKm <= MOON_DIST_KM * 1.5
      : this.result.valid;
    const score = validShot ? scoreForMiss(moon ? missKm / 20 : missKm) : 0;
    const isGolf = this.mode === 'golf';
    if (isGolf) this.golfAttempt++;
    const attempt = isGolf ? this.golfAttempt : this.rows.length + 1;
    const hit = isGolf && this.result.missKm <= GOLF_HIT_KM;
    const finished = isGolf
      ? hit || this.golfAttempt >= GOLF_MAX_SHOTS
      : this.rows.length + 1 >= this.deliveryTargets.length;
    if (isGolf && finished) this.golfDone = true;
    const mult = isGolf ? golfMultiplier(attempt) : 1;
    // в гольфе баллы начисляются за каждый удар со своим множителем, итог — сумма
    const finalScore = isGolf ? Math.round(score * mult) : score;

    this.rows.push({
      city: this.target,
      distanceKm: dist,
      missKm,
      score: finalScore,
      valid: this.result.valid,
    });
    this.landingSmokeAt = this.result.flight.impact ? performance.now() : 0;
    this.landingAt = performance.now();
    if (this.result.flight.impact) {
      const at = this.result.flight.impact.clone().multiplyScalar(KM);
      this.landingDust(at.clone());
      // направление и скорость в момент касания — по двум последним точкам трассы
      const pts = this.result.flight.points;
      const n = pts.length;
      if (n > 2) {
        const a = pts[n - 2].clone().multiplyScalar(KM);
        const b = pts[n - 1].clone().multiplyScalar(KM);
        const dir = b.sub(a);
        const upAt = at.clone().normalize();
        dir.addScaledVector(upAt, -dir.dot(upAt)); // по касательной
        const speed = dir.length(); // в единицах радиуса за шаг выборки
        if (dir.lengthSq() > 1e-14) {
          this.rollDir = dir.normalize();
          this.rollLen = THREE.MathUtils.clamp(speed * 6, 0.0003, 0.0045);
          this.rollFrom = at.clone();
          this.rollT0 = performance.now();
          // след: линия по поверхности от точки касания до места остановки
          if (!this.skidLine) {
            this.skidLine = new THREE.Line(
              new THREE.BufferGeometry(),
              new THREE.LineBasicMaterial({ color: 0x0a0a0a, transparent: true, opacity: 0.75 })
            );
            this.skidLine.frustumCulled = false;
            this.skidLine.renderOrder = 19;
            this.scene.add(this.skidLine);
          }
          this.skidLine.visible = true;
          this.skidLine.geometry.dispose();
          this.skidLine.geometry = new THREE.BufferGeometry().setFromPoints([at.clone(), at.clone()]);
        }
      }
    }
    const ll = this.result.flight.impactLatLon;
    this.impactCity = ll
      ? { name: 'Место падения', country: '', lat: ll.lat, lon: ll.lon }
      : null;
    this.cineShots = 0;
    this.cineNext = performance.now() + 4500;
    if (this.result.flight.impact && !moon) {
      this.showMissArc(this.result.flight.impact, latLonToVec3(this.target.lat, this.target.lon, 1), this.result.missKm);
      if (this.flightCamMode !== 'side') this.deliveryFocus = null;
    }
    this.onDelivery?.(this.rows[this.rows.length - 1] ?? { city: this.target, distanceKm: dist, missKm: this.result.missKm, score, valid: this.result.valid }, ideal);

    // камера остаётся на кадре промаха, игрока ждёт модалка с итогом
    this.setPhase('delivery');
    this.pendingAdvance = null;
    this.onLanding?.({
      mode: this.mode,
      outcome: this.result.flight.outcome,
      attempt,
      maxAttempts: isGolf ? GOLF_MAX_SHOTS : this.deliveryTargets.length,
      multiplier: mult,
      hit,
      name: this.target.name,
      country: this.target.country,
      missKm,
      valid: validShot,
      score: finalScore,
      total: this.totalScore(),
      index: isGolf ? attempt : this.rows.length,
      totalCount: isGolf ? GOLF_MAX_SHOTS : this.deliveryTargets.length,
      last: finished,
      ideal: { speed: ideal.params.speed, elevDeg: ideal.params.elevDeg, azDeg: ideal.params.azDeg },
      mine: { speed: this.params.speed, elevDeg: this.params.elevDeg, azDeg: this.params.azDeg },
    });
  }

  hideResultVisuals(): void {
    this.actualTrail.visible = false;
    this.idealLine.visible = false;
    this.impactMarker.visible = false;
    this.projectile.visible = false;
    this.clearPatches();
  }

  /** Вернуться к наводке с той же позицией (кнопка «Ещё залп») */
  resetToAim(): void {
    if (!this.origin) return;
    this.hideResultVisuals();
    this.result = null;
    this.timeScale = 1;
    const pos = latLonToVec3(this.origin.lat, this.origin.lon, DISPLAY_R * 1.0005);
    const { up } = localFrame(this.origin.lat, this.origin.lon);
    this.controls.target.copy(pos);
    this.camera.position.copy(pos.clone().addScaledVector(up, AIM_CAM_DIST));
    this.controls.update();
    this.aimRay.visible = true;
    this.setPhase('aim');
    this.updateDetailLevels(true);
  }

  // ---------- цикл ----------

  private lastZoomKm = 0;

  private tick(): void {
    const dt = Math.min(this.clock.getDelta(), 0.1);

    // масштаб в кадре — для индикатора зума
    const spanKm = 2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * Math.max(0.002, this.camera.position.distanceTo(this.controls.target)) * R_EARTH;
    if (Math.abs(spanKm - this.lastZoomKm) > this.lastZoomKm * 0.01) {
      this.lastZoomKm = spanKm;
      this.onZoom?.(spanKm);
    }

    // подсветка «от зрителя», чтобы ствол и тумба читались с любого ракурса
    if (this.fillLight) {
      this.fillLight.position.copy(this.camera.position);
      this.fillLight.target.position.copy(this.controls.target);
      this.fillLight.target.updateMatrixWorld();
    }
    this.updateDetailLevels();
    this.updateGridLabels();
    this.updateBursts(dt);

    // метка «сквозь шар» держит постоянный экранный размер, иначе на обзоре это 2 пикселя
    if (this.targetGhost) {
      const d = this.camera.position.distanceTo(this.targetMarker.position);
      const hPerPx = (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * d) / this.renderer.domElement.clientHeight;
      const k = (22 * hPerPx) / 0.0125;
      this.targetGhost.scale.setScalar(THREE.MathUtils.clamp(k, 1, 400));
    }

    if (this.animating) {
      if (this.timeScale > 0) {
        this.flightT += dt * this.playRate * this.timeScale;
      }
      const t = Math.min(this.flightT, this.flightEndT);
      const { pos, idx, pathKm } = this.sampleAt(t);
      this.projectile.position.copy(pos);
      // медленное кувыркание посылки в полёте
      this.projectile.rotation.y += dt * 0.55;
      this.projectile.rotation.x += dt * 0.32;
      this.projectile.rotation.z += dt * 0.18;
      // снаряд — маркер постоянного экранного размера, а не 38-километровый шар
      const camDist = this.camera.position.distanceTo(pos);
      this.projectile.visible = true;
      // посылка уменьшается с расстоянием, но не мельче 10 px на экране
      const pxPerUnit = this.renderer.domElement.clientHeight /
        (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * Math.max(1e-4, camDist));
      const realSize = 0.0006;
      // пружина при вылете: короткий «отскок» масштаба, затухающий за ~0.4 с
      const sinceLaunch = (performance.now() - this.launchAnimAt) / 1000;
      const spring = sinceLaunch < 1.2 ? 1 + 0.26 * Math.exp(-sinceLaunch * 7.5) * Math.sin(sinceLaunch * 24) : 1;
      this.projectile.scale.setScalar((Math.max(realSize, 10 / pxPerUnit) / 0.008) * spring);
      this.projectileGlow.visible = true;
      this.actualTrailGeom.setDrawRange(0, Math.max(2, idx + 1));

      const altKm = Math.max(0, pos.length() - DISPLAY_R) * R_EARTH;
      const distTargetKm = this.target
        ? this.target.name === 'Луна'
          ? Math.max(0, pos.distanceTo(this.moonMesh.position) - MOON_RADIUS_KM * KM) * R_EARTH
          : pos.distanceTo(latLonToVec3(this.target.lat, this.target.lon, DISPLAY_R)) * R_EARTH
        : 0;
      this.onFlight?.({
        t,
        altKm,
        distTargetKm,
        pathKm,
        toMoonKm: pos.distanceTo(this.moonMesh.position) * R_EARTH,
        paused: this.timeScale === 0,
      });

    // камера-сопровождение: сбоку-сзади от посылки, а не сверху.
    // Правой кнопкой мыши можно вращать камеру вокруг посылки — пока игрок крутит,
    // автоподстройка не мешает.
    const nowMs = performance.now();
    if (this.launchHold > 0) {
      this.launchHold -= dt;
      this.controls.target.lerp(this.origin ? latLonToVec3(this.origin.lat, this.origin.lon, DISPLAY_R) : pos, 1 - Math.pow(0.0001, dt));
      this.controls.update();
    } else if (nowMs < this.userOrbitUntil) {
      const offset = this.camera.position.clone().sub(this.controls.target);
      this.controls.target.copy(pos);
      this.camera.position.copy(pos).add(offset);
      this.controls.update();
    } else {
      const r = pos.length();
      const up = pos.clone().normalize();
      this.camera.up.copy(up);
      // виды со старта и с финиша: линии траектории не рисуем, вместо них — метеорный шлейф
      const farView = this.flightCamMode === 'launch' || this.flightCamMode === 'finish';
      // линии траектории рисуем только в боковом виде: во всех остальных они мешают
      this.actualTrail.visible = this.flightCamMode === 'side' || this.flightCamMode === 'far';
      if (this.flightCamMode !== 'side' && this.flightCamMode !== 'far') this.idealLine.visible = false;
      this.meteorTail.visible = farView;
      if (farView) this.updateMeteorTail(pos, idx);
      // перед приземлением принудительно боковой вид — иначе камера ныряет в грунт
      if (this.flightCamMode === 'parcel' && altKm < 150) this.setFlightCamMode('side');
      const aheadIdx = Math.min(idx + 2, this.flightPoints.length - 1);
      const vel = this.flightPoints[aheadIdx].clone().sub(pos);
      if (vel.lengthSq() < 1e-12) vel.copy(up).cross(new THREE.Vector3(1, 0, 0));
      vel.normalize();
      const side = new THREE.Vector3().crossVectors(vel, up);
      if (side.lengthSq() < 1e-9) side.set(1, 0, 0);
      side.normalize();

      if (this.flightCamMode === 'parcel') {
        // вид от первого лица: камера на посылке, всегда смотрит на точку цели
        const camPos = pos.clone().addScaledVector(up, 0.0016);
        if (camPos.length() < DISPLAY_R * 1.01) camPos.setLength(DISPLAY_R * 1.01);
        const goal = this.target?.name === 'Луна'
          ? this.moonMesh.position.clone()
          : this.target
            ? latLonToVec3(this.target.lat, this.target.lon, DISPLAY_R * 1.0005)
            : pos.clone().addScaledVector(vel, 0.05);
        this.camera.position.copy(camPos);
        this.controls.target.copy(goal);
        this.camera.lookAt(goal);
        this.controls.update();
        this.projectileGlow.visible = false;
        this.projectile.visible = false;
      } else if (this.flightCamMode === 'far') {
        // издалека: камера над серединой дуги «старт → цель», виден весь глобус и обе точки
        if (this.origin && this.target) {
          const a = latLonToVec3(this.origin.lat, this.origin.lon, 1).normalize();
          const b = latLonToVec3(this.target.lat, this.target.lon, 1).normalize();
          const mid = a.clone().add(b).normalize();
          if (mid.lengthSq() < 1e-6) mid.copy(MOON_DIR);
          const camPos = mid.multiplyScalar(3.6);
          const baseUp = localFrame(this.origin.lat, this.origin.lon).up;
          this.camera.up.copy(baseUp);
          this.camera.position.lerp(camPos, 1 - Math.pow(0.0008, dt));
          this.controls.target.lerp(new THREE.Vector3(0, 0, 0), 1 - Math.pow(0.004, dt));
          this.camera.lookAt(this.controls.target);
          this.controls.update();
        }
      } else if (this.flightCamMode === 'launch' || this.flightCamMode === 'finish') {
        // неподвижная камера на старте или на финише, следит за посылкой
        const anchorCity = this.flightCamMode === 'launch' ? this.origin : this.target;
        if (anchorCity) {
          const anchorUp = localFrame(anchorCity.lat, anchorCity.lon).up;
          const anchorPos = latLonToVec3(anchorCity.lat, anchorCity.lon, DISPLAY_R * 1.0005)
            .addScaledVector(anchorUp, 0.018);
          this.camera.up.copy(anchorUp);
          this.camera.position.lerp(anchorPos, 1 - Math.pow(0.0008, dt));
          this.controls.target.lerp(pos, 1 - Math.pow(0.0008, dt));
          this.camera.lookAt(this.controls.target);
          this.controls.update();
        }
      } else {
      // отходим с ростом пути: близко у старта, широко на длинной дуге
      const grow = Math.min(1, pathKm / 20000);
      const d = 0.16 + r * 0.28 + grow * 0.55;
      const desired = pos
        .clone()
        .addScaledVector(side, d * 0.8)
        .addScaledVector(vel, -d * 0.5)
        .addScaledVector(up, d * 0.35);
      this.camera.position.lerp(desired, 1 - Math.pow(0.0015, dt));
      this.controls.target.lerp(pos, 1 - Math.pow(0.0015, dt));
      this.camera.lookAt(pos);
      this.controls.update();
      }
    }

      if (this.flightT >= this.flightEndT) this.finishFlight();
    } else {
      if (this.phase === 'delivery' || this.focusingBase) {
        // на паузе игрок может вращать камеру сам — тогда не перехватываем управление
        if (performance.now() < this.userOrbitUntil) {
          this.controls.update();
        } else if (this.phase === 'delivery' && this.result?.flight.impact) {
          // кинематографичный показ: общий план → сверху → от цели → у точки падения
          const now = performance.now();
          if (now >= this.cineNext) {
            this.cineShots++;
            this.cineNext = now + 5200;
          }
          const pose = this.cinematicPose(this.cineShots);
          if (pose) {
            const k = 1 - Math.pow(0.06, dt);
            this.camera.up.lerp(pose.up, 0.15);
            this.camera.position.lerp(pose.pos, k);
            this.controls.target.lerp(pose.target, k);
            this.camera.lookAt(this.controls.target);
            this.controls.update();
          }
        } else {
          this.returnCameraToBase(dt);
          if (this.focusingBase && this.camera.position.distanceTo(this.aimCameraPose().pos) < 0.002) {
            this.focusingBase = false;
          }
        }
      } else {
        if (this.azLinked && this.origin) {
          this.applyAzLinkedPose();
        } else {
          this.controls.update();
          this.clampAimCamera();
        }
      }
    }

    // камера не уходит под поверхность ни в одном режиме:
    // у самой земли держим более щедрый запас, иначе патч карты остаётся выше камеры
    const nearGround = this.camera.position.distanceTo(this.controls.target) < 0.02;
    const minRadius = DISPLAY_R * (nearGround ? 1.012 : 1.006);
    if (this.camera.position.length() < minRadius) this.camera.position.setLength(minRadius);

    // посылка катится по поверхности после касания и оставляет чёрный след
    if (this.phase === 'delivery' && this.result?.flight.impact) {
      const at = this.result.flight.impact.clone().multiplyScalar(KM);
      const upAt = at.clone().normalize();
      let pos = at.clone();
      if (this.rollFrom && this.rollDir) {
        const k = THREE.MathUtils.clamp((performance.now() - this.rollT0) / 950, 0, 1);
        const ease = 1 - Math.pow(1 - k, 3); // быстро стартует, мягко останавливается
        pos = this.rollFrom.clone().addScaledVector(this.rollDir, this.rollLen * ease);
        if (this.skidLine) {
          const a = this.rollFrom.clone().addScaledVector(upAt, 0.00035);
          const b = pos.clone().addScaledVector(upAt, 0.00035);
          this.skidLine.geometry.dispose();
          this.skidLine.geometry = new THREE.BufferGeometry().setFromPoints([a, b]);
        }
      }
      const stopPos = pos.clone().addScaledVector(upAt, 0.0003);
      this.projectile.visible = true;
      this.projectileGlow.visible = false;
      this.projectile.position.copy(stopPos);
      const camDist = this.camera.position.distanceTo(stopPos);
      const pxPerUnit = (2 * Math.tan((this.camera.fov * Math.PI) / 360) * camDist) / (this.renderer.domElement.clientHeight || 600);
      this.projectile.scale.setScalar(Math.max(18 * pxPerUnit, 0.00035) / 0.008);
      const rolled = this.rollFrom ? THREE.MathUtils.clamp((performance.now() - this.rollT0) / 950, 0, 1) : 1;
      this.projectile.rotation.set(0.45 + rolled * 1.6, 0.8, 0.15 + rolled * 0.9);
    }

    // дым в точке падения — подсыпаем, пока показывается сцена результата
    if (
      this.phase === 'delivery' &&
      this.landingSmokeAt > 0 &&
      performance.now() - this.landingSmokeAt > 900 &&
      this.result?.flight.impact
    ) {
      this.landingSmokeAt = performance.now();
      const since = performance.now() - (this.landingAt || 0);
      const at = this.result.flight.impact.clone().multiplyScalar(KM);
      if (since < 2600) this.landingDust(at);
      else this.smokeColumn(at);
    }

    // клавиатурное наведение: A/D — азимут, W/S — угол к горизонту
    if ((this.phase === 'aim' || this.phase === 'setup') && this.keys.size > 0) {
      const dAz = (this.keys.has('right') ? 1 : 0) - (this.keys.has('left') ? 1 : 0);
      const dEl = (this.keys.has('up') ? 1 : 0) - (this.keys.has('down') ? 1 : 0);
      const dV = (this.keys.has('faster') ? 1 : 0) - (this.keys.has('slower') ? 1 : 0);
      if (dV !== 0) {
        this.params.speed = THREE.MathUtils.clamp(this.params.speed + dV * 2 * dt, 1, 12);
      }
      if (dAz !== 0 || dEl !== 0 || dV !== 0) {
        this.params.azDeg = THREE.MathUtils.clamp(this.params.azDeg + dAz * 45 * dt, -180, 180);
        this.params.elevDeg = THREE.MathUtils.clamp(this.params.elevDeg + dEl * 30 * dt, 0, 89);
        this.updateCannonOrientation();
        this.onControlsChanged?.({ ...this.params });
      }
    }

    // метка Луны: прицел постоянного размера на экране и всегда к камере
    if (this.target?.name === 'Луна') {
      const dist = this.camera.position.distanceTo(this.targetMarker.position);
      const h = this.renderer.domElement.clientHeight || 600;
      const unitsPerPx = (2 * dist * Math.tan((this.camera.fov * Math.PI) / 360)) / h;
      this.targetMarker.scale.setScalar((64 * unitsPerPx) / 0.0125);
      this.targetMarker.lookAt(this.camera.position);
    }

    // облака: медленный дрейф и затухание вблизи поверхности
    if (this.cloudMesh) {
      // вблизи поверхности плоская текстура облаков выглядит нарисованной —
      // плавно уводим её в ноль до ~120 км и возвращаем в космосе
      const alt = this.camera.position.length() - DISPLAY_R;
      const t = THREE.MathUtils.clamp((alt - 0.018) / 0.15, 0, 1);
      const soft = t * t * (3 - 2 * t);
      (this.cloudMesh.material as THREE.ShaderMaterial).uniforms.uOpacity.value = 0.95 * soft;
      if (this.cloudTex) this.cloudTex.offset.x = (performance.now() * 0.000006) % 1;
    }

    if (this.pendingAdvance !== null && performance.now() >= this.pendingAdvance) {
      this.pendingAdvance = null;
      this.nextDelivery();
    }

    this.renderer.render(this.scene, this.camera);
  }

  /** Дуга по большому кругу от точки падения к цели + подпись дистанции */
  private showMissArc(impact: THREE.Vector3, target: THREE.Vector3, missKm: number): void {
    const a = impact.clone().normalize();
    const b = target.clone().normalize();
    const angle = a.angleTo(b);
    const pts: THREE.Vector3[] = [];
    const n = 48;
    if (angle < 1e-6) {
      pts.push(a.clone().multiplyScalar(DISPLAY_R * 1.0015));
    } else {
      const sa = Math.sin(angle);
      for (let i = 0; i <= n; i++) {
        const t = i / n;
        pts.push(
          a
            .clone()
            .multiplyScalar(Math.sin((1 - t) * angle) / sa)
            .addScaledVector(b, Math.sin(t * angle) / sa)
            .normalize()
            .multiplyScalar(DISPLAY_R * 1.0015)
        );
      }
    }
    this.missLine.geometry.dispose();
    this.missLine.geometry = new THREE.BufferGeometry().setFromPoints(pts);
    this.missLine.computeLineDistances();
    this.missLine.visible = true;

    // только цифра расстояния, без слова «промах»
    this.missLabel.set(isFinite(missKm) ? formatKm(missKm) : 'потеряна');

    // камера на паузе охватывает и точку падения, и цель
    const midPoint = a.clone().add(b).normalize();
    const arcAngle = a.angleTo(b);
    const camDist = Math.max(0.07, arcAngle * 1.45 + 0.06);
    const camSide = new THREE.Vector3().crossVectors(midPoint, new THREE.Vector3(0, 1, 0));
    if (camSide.lengthSq() < 1e-9) camSide.set(1, 0, 0);
    camSide.normalize();
    this.deliveryFocus = {
      pos: midPoint.clone().addScaledVector(camSide, camDist * 0.16).addScaledVector(midPoint, camDist),
      target: midPoint,
    };

    // подпись сдвигаем вбок от дуги, чтобы пунктир её не перечёркивал
    const perp = new THREE.Vector3().crossVectors(midPoint, b.clone().sub(a));
    if (perp.lengthSq() < 1e-12) perp.copy(midPoint);
    perp.normalize();
    const labelPos = midPoint.clone().multiplyScalar(DISPLAY_R * 1.03).addScaledVector(perp, 0.0075);
    this.missLabel.sprite.position.copy(labelPos);
    this.missLabel.sprite.visible = true;
    // размер подписи подбираем так, чтобы она читалась при текущем удалении камеры
    const camDistToLabel = Math.max(0.005, this.deliveryFocus ? this.deliveryFocus.pos.distanceTo(labelPos) : 0.05);
    const labelH = 2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * camDistToLabel * 0.09;
    this.missLabel.sprite.scale.set(labelH * 2, labelH, 1);
  }

  /** Поза камеры наводки: южнее базы, 45° над горизонтом, взгляд на север */
  /** Вращение камеры наводки вокруг точки старта: dx — азимут, dy — угол над горизонтом */
  private orbitAimBy(dx: number, dy: number): void {
    const center = this.aimFocus === 'target' ? this.target : this.origin;
    if (!center) return;
    const { up, east, north } = localFrame(center.lat, center.lon);
    const off = this.camera.position.clone().sub(this.controls.target);
    const dist = off.length();
    if (dist < 1e-4) return;
    const dir = off.normalize();
    let el = Math.asin(THREE.MathUtils.clamp(dir.dot(up), -1, 1));
    let az = Math.atan2(dir.dot(east), dir.dot(north));
    const k = 0.0042;
    az -= dx * k;
    const closeZoom2 = this.camera.position.distanceTo(this.controls.target) < 0.024;
    const up3 = this.target?.name === 'Луна' || closeZoom2 ? -80 : 12;
    el = THREE.MathUtils.clamp(el - dy * k, THREE.MathUtils.degToRad(up3), THREE.MathUtils.degToRad(85));
    const fixed = north
      .clone()
      .multiplyScalar(Math.cos(az))
      .addScaledVector(east, Math.sin(az))
      .multiplyScalar(Math.cos(el))
      .addScaledVector(up, Math.sin(el));
    this.camera.position.copy(this.controls.target).addScaledVector(fixed, dist);
    this.camera.up.copy(up);
    this.camera.lookAt(this.controls.target);
    this.camera.updateMatrixWorld();
  }

  /** В наводке держим камеру в пределах углов над местным горизонтом —
   *  иначе в южном полушарии вращение упирается в грунт и «залипает» */
  private clampAimCamera(): void {
    const center = this.aimFocus === 'target' ? this.target : this.origin;
    if (!center || (this.phase !== 'aim' && this.phase !== 'setup')) return;
    const { up, east, north } = localFrame(center.lat, center.lon);
    const off = this.camera.position.clone().sub(this.controls.target);
    const dist = off.length();
    if (dist < 1e-4) return;
    const dir = off.normalize();
    const el = Math.asin(THREE.MathUtils.clamp(dir.dot(up), -1, 1));
    // ближний зум (< 3000 км) — снимаем нижний предел, чтобы можно было смотреть в небо
    const closeZoom = this.camera.position.distanceTo(this.controls.target) < 0.024;
    const lookingUp = this.target?.name === 'Луна' || closeZoom;
    const minEl = THREE.MathUtils.degToRad(lookingUp ? -80 : 12);
    const maxEl = THREE.MathUtils.degToRad(lookingUp ? 85 : 82);
    const elClamped = THREE.MathUtils.clamp(el, minEl, maxEl);
    if (Math.abs(elClamped - el) < 1e-4) return;
    const az = Math.atan2(dir.dot(east), dir.dot(north));
    const fixed = north
      .clone()
      .multiplyScalar(Math.cos(az))
      .addScaledVector(east, Math.sin(az))
      .multiplyScalar(Math.cos(elClamped))
      .addScaledVector(up, Math.sin(elClamped));
    this.camera.position.copy(this.controls.target).addScaledVector(fixed, dist);
  }

  /** Точка поверхности шара под экранными координатами (для захвата и зума к курсору) */
  private pickSurface(clientX: number, clientY: number): THREE.Vector3 | null {
    if (!this.globeMesh) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObject(this.globeMesh, false);
    return hits.length > 0 ? hits[0].point.clone() : null;
  }

  private aimCameraPose(): { pos: THREE.Vector3; target: THREE.Vector3 } {
    const lat = this.origin ? this.origin.lat : 0;
    const lon = this.origin ? this.origin.lon : 0;
    const basePos = latLonToVec3(lat, lon, DISPLAY_R * 1.0005);
    const { up, east, north } = localFrame(lat, lon);
    // камера стоит южнее базы и смотрит на север
    const az = Math.PI;
    const horiz = north
      .clone()
      .multiplyScalar(Math.cos(az))
      .addScaledVector(east, Math.sin(az));
    const pitch = Math.PI / 6; // 30° над горизонтом
    const dir = horiz
      .multiplyScalar(Math.cos(pitch))
      .addScaledVector(up, Math.sin(pitch))
      .normalize();
    return { pos: basePos.clone().addScaledVector(dir, AIM_CAM_DIST), target: basePos };
  }

  /** Плавный возврат камеры к базе после доставки */
  private returnCameraToBase(dt: number): void {
    if (this.landHold > 0) {
      // сначала показываем пыль на месте падения, потом отъезжаем к дуге промаха
      this.landHold -= dt;
      const last = this.flightPoints[this.flightPoints.length - 1];
      if (last) this.controls.target.lerp(last, 1 - Math.pow(0.0005, dt));
      this.camera.lookAt(this.controls.target);
      return;
    }
    if (this.deliveryFocus) {
      const k = 1 - Math.pow(0.03, dt);
      this.camera.position.lerp(this.deliveryFocus.pos, k);
      this.controls.target.lerp(this.deliveryFocus.target, k);
      this.camera.lookAt(this.controls.target);
      return;
    }
    if (!this.origin) return;
    const pose = this.aimCameraPose();
    const k = 1 - Math.pow(0.03, dt);
    this.camera.position.lerp(pose.pos, k);
    this.controls.target.lerp(pose.target, k);
    this.camera.lookAt(this.controls.target);
  }

  private sampleAt(t: number): { pos: THREE.Vector3; idx: number; pathKm: number } {
    const times = this.flightTimes;
    const pts = this.flightPoints;
    if (pts.length < 2) return { pos: pts[0] ?? new THREE.Vector3(DISPLAY_R, 0, 0), idx: 0, pathKm: 0 };
    let lo = 0;
    let hi = times.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= t) lo = mid;
      else hi = mid;
    }
    const t0 = times[lo];
    const t1 = times[hi] ?? t0 + 1;
    const f = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
    const fc = THREE.MathUtils.clamp(f, 0, 1);
    const p0 = this.flightPaths[lo] ?? 0;
    const p1 = this.flightPaths[hi] ?? p0;
    return {
      pos: pts[lo].clone().lerp(pts[hi] ?? pts[lo], fc),
      idx: lo,
      pathKm: p0 + (p1 - p0) * fc,
    };
  }

  private setPhase(phase: Phase): void {
    this.phase = phase;
    // посылка на рельсе существует только до выстрела — иначе на площадке
    // остаётся «двойник», пока летит настоящая
    if (this.railParcel) this.railParcel.visible = phase === 'aim' || phase === 'setup';
    this.controls.enabled = phase === 'aim' || phase === 'setup' || phase === 'flight' || phase === 'delivery';
    // колесо в наводке не смещает центр вращения — иначе пушка уезжает из кадра
    this.controls.zoomToCursor = phase !== 'aim';
    this.onPhase?.(phase);
  }

  private onResize(): void {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  // ---------- для UI ----------

  getOrigin(): City | null {
    return this.origin;
  }

  getTarget(): City | null {
    return this.target;
  }

  getInfo() {
    if (!this.origin || !this.target) return null;
    return {
      distanceKm:
        this.target.name === 'Луна'
          ? MOON_DIST_KM - R_EARTH
          : distanceKm({ lat: this.origin.lat, lon: this.origin.lon }, { lat: this.target.lat, lon: this.target.lon }),
      bearingDeg: bearingDeg({ lat: this.origin.lat, lon: this.origin.lon }, { lat: this.target.lat, lon: this.target.lon }),
      attribution: ATTRIBUTION,
      maxPathKm: MAX_PATH_KM,
    };
  }

  getResult(): ShotResult | null {
    return this.result;
  }

  score(missKm: number) {
    const score = scoreForMiss(missKm);
    return { score, grade: gradeForScore(score) };
  }

  describeOutcome(result: ShotResult) {
    return outcomeLabel(result.flight.outcome);
  }
}
