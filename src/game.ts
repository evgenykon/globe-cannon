import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { R_EARTH, bearingDeg, distanceKm, latLonToVec3, localFrame, type LatLon } from './geo';
import type { City } from './cities';
import {
  compositeRegion,
  compositeWorld,
  buildGlobeGeometry,
  buildPatchGeometry,
  featherTexture,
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
/** базовая скорость воспроизведения: секунд симуляции на секунду реального времени */
const BASE_RATE = 100;
/** доступные множители ускорения времени (0 = пауза) */
export const TIME_SCALES = [0, 1, 2, 4, 8, 10];
/** направление на Луну в сцене */
const MOON_DIR = new THREE.Vector3(0.62, 0.22, -0.75).normalize();
const MOON_POS_KM = MOON_DIR.clone().multiplyScalar(MOON_DIST_KM);

export type Phase = 'loading' | 'setup' | 'aim' | 'flight' | 'result';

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
  private globeMaterial: THREE.MeshPhongMaterial;
  private patches: THREE.Mesh[] = [];

  private cannonGroup = new THREE.Group();
  private barrelPivot = new THREE.Group();
  private aimRay: THREE.Line;
  private targetMarker = new THREE.Group();
  private impactMarker = new THREE.Group();
  private moonMesh: THREE.Mesh;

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
  private animating = false;

  onPhase?: (phase: Phase) => void;
  onWorldProgress?: (info: ProgressInfo) => void;
  onRegionProgress?: (info: ProgressInfo) => void;
  onFlight?: (hud: FlightHud) => void;
  onResult?: (result: ShotResult, ideal: ShotResult) => void;
  onError?: (msg: string) => void;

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
    this.controls.zoomSpeed = 0.8;
    this.controls.minDistance = 0.02;
    this.controls.maxDistance = 140;

    this.scene.background = new THREE.Color(0x05070d);
    this.addLights();
    this.addStars();

    this.globeMaterial = new THREE.MeshPhongMaterial({ color: 0x1b3b52, shininess: 2, specular: 0x111111 });
    this.buildGlobe(null);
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
    this.actualTrailGeom = new THREE.BufferGeometry();
    this.actualTrail = new THREE.Line(this.actualTrailGeom, new THREE.LineBasicMaterial({ color: 0xffc447 }));
    this.actualTrail.frustumCulled = false;
    this.actualTrail.visible = false;
    this.scene.add(this.actualTrail);
    this.idealLine = this.makeLine(0x64f0a0, 0.85);
    this.idealLine.visible = false;
    this.scene.add(this.idealLine);

    this.projectile = new THREE.Mesh(new THREE.SphereGeometry(0.006, 16, 12), new THREE.MeshBasicMaterial({ color: 0xffd479 }));
    this.projectile.visible = false;
    const glow = new THREE.Mesh(
      new THREE.SphereGeometry(0.013, 16, 12),
      new THREE.MeshBasicMaterial({ color: 0xff8844, transparent: true, opacity: 0.28, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    this.projectile.add(glow);
    this.scene.add(this.projectile);

    this.cannonGroup.visible = false;
    this.scene.add(this.cannonGroup);
    this.buildCannon();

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
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      blending: THREE.AdditiveBlending,
      side: THREE.BackSide,
      depthWrite: false,
      vertexShader: `
        varying vec3 vNormal;
        varying vec3 vView;
        void main() {
          vNormal = normalize(normalMatrix * normal);
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vView = normalize(-mv.xyz);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: `
        varying vec3 vNormal;
        varying vec3 vView;
        void main() {
          float f = 1.0 - abs(dot(normalize(vNormal), normalize(vView)));
          float a = pow(f, 3.0);
          gl_FragColor = vec4(vec3(0.24, 0.52, 1.0) * a * 1.4, a);
        }
      `,
    });
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(DISPLAY_R * 1.045, 64, 48), mat);
    this.scene.add(mesh);
  }

  private buildGlobe(layer: TileLayer | null): void {
    if (this.globeMesh) {
      this.scene.remove(this.globeMesh);
      this.globeMesh.geometry.dispose();
    }
    const geo = buildGlobeGeometry(DISPLAY_R, layer, 384, 192);
    if (layer) {
      this.globeMaterial.map = layer.texture;
      this.globeMaterial.color.set(0xffffff);
      this.globeMaterial.needsUpdate = true;
    }
    this.globeMesh = new THREE.Mesh(geo, this.globeMaterial);
    this.scene.add(this.globeMesh);
  }

  private makeLine(color: number, opacity: number): THREE.Line {
    const geo = new THREE.BufferGeometry();
    const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color, transparent: true, opacity }));
    line.frustumCulled = false;
    return line;
  }

  private buildCannon(): void {
    const mat = new THREE.MeshStandardMaterial({ color: 0x8f969f, metalness: 0.75, roughness: 0.35 });
    const dark = new THREE.MeshStandardMaterial({ color: 0x33383f, metalness: 0.5, roughness: 0.6 });

    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.0052, 0.0062, 0.0026, 20), dark);
    base.position.y = 0.0013;
    this.cannonGroup.add(base);

    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(0.0088, 0.0008, 8, 32),
      new THREE.MeshBasicMaterial({ color: 0x3fe0ff, transparent: true, opacity: 0.8 })
    );
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.0004;
    this.cannonGroup.add(ring);

    this.barrelPivot.position.y = 0.0026;
    this.cannonGroup.add(this.barrelPivot);

    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.0011, 0.0017, 0.0135, 14), mat);
    barrel.position.y = 0.00675;
    this.barrelPivot.add(barrel);

    const muzzle = new THREE.Mesh(
      new THREE.SphereGeometry(0.0022, 12, 10),
      new THREE.MeshBasicMaterial({ color: 0xffd479, transparent: true, opacity: 0.75 })
    );
    muzzle.position.y = 0.014;
    this.barrelPivot.add(muzzle);
  }

  private buildTargetMarker(): void {
    this.targetMarker.clear();
    const { up, east, north } = localFrame(this.target!.lat, this.target!.lon);
    const pos = latLonToVec3(this.target!.lat, this.target!.lon, DISPLAY_R * 1.0005);
    this.targetMarker.position.copy(pos);
    this.targetMarker.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(east, up, north));

    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(0.0125, 0.0014, 8, 40),
      new THREE.MeshBasicMaterial({ color: 0xff4d5e, transparent: true, opacity: 0.95 })
    );
    ring.rotation.x = Math.PI / 2;
    this.targetMarker.add(ring);

    const circle2 = new THREE.Mesh(
      new THREE.TorusGeometry(0.006, 0.0009, 8, 32),
      new THREE.MeshBasicMaterial({ color: 0xff4d5e, transparent: true, opacity: 0.6 })
    );
    circle2.rotation.x = Math.PI / 2;
    this.targetMarker.add(circle2);

    const pin = new THREE.Mesh(new THREE.CylinderGeometry(0.0009, 0.0009, 0.022, 8), new THREE.MeshBasicMaterial({ color: 0xff4d5e }));
    pin.position.y = 0.011;
    this.targetMarker.add(pin);

    this.targetMarker.visible = true;
  }

  // ---------- загрузка и позиционирование ----------

  async loadWorld(): Promise<void> {
    try {
      const quick = await compositeWorld(2, this.onWorldProgress);
      this.buildGlobe(quick);
      const detailed = await compositeWorld(4, this.onWorldProgress);
      this.buildGlobe(detailed);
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
    this.timeScale = 1;

    this.hideResultVisuals();

    const pos = latLonToVec3(origin.lat, origin.lon, DISPLAY_R * 1.0005);
    const { up, east, north } = localFrame(origin.lat, origin.lon);
    this.cannonGroup.position.copy(pos);
    this.cannonGroup.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(east, up, north));
    this.cannonGroup.visible = true;

    this.buildTargetMarker();
    this.params.azDeg = bearingDeg({ lat: origin.lat, lon: origin.lon }, { lat: target.lat, lon: target.lon });
    this.updateCannonOrientation();

    this.controls.target.copy(pos);
    this.camera.position.copy(pos.clone().addScaledVector(up, 0.16));
    this.controls.enabled = true;
    this.controls.update();

    this.setPhase('aim');

    await Promise.all([this.addDetailPatch(origin), this.addDetailPatch(target)]);
  }

  private async addDetailPatch(city: City): Promise<void> {
    try {
      const layer = await compositeRegion(9, { lat: city.lat, lon: city.lon }, 1.1, this.onRegionProgress);
      featherTexture(layer.texture, layer.canvas, 90);
      const span = 2.0;
      const geo = buildPatchGeometry(DISPLAY_R * 1.0006, layer, span, span, { lat: city.lat, lon: city.lon }, 96);
      const mat = new THREE.MeshBasicMaterial({
        map: layer.texture,
        transparent: true,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.renderOrder = 2;
      this.scene.add(mesh);
      this.patches.push(mesh);
    } catch (e) {
      console.warn('detail patch failed', city.name, e);
    }
  }

  private clearPatches(): void {
    for (const p of this.patches) {
      this.scene.remove(p);
      p.geometry.dispose();
      (p.material as THREE.Material).dispose();
    }
    this.patches = [];
  }

  // ---------- наведение ----------

  setParams(params: ShotParams): void {
    this.params = params;
    this.updateCannonOrientation();
  }

  getParams(): ShotParams {
    return this.params;
  }

  setTimeScale(scale: number): void {
    this.timeScale = scale;
  }

  private updateCannonOrientation(): void {
    const el = (this.params.elevDeg * Math.PI) / 180;
    const az = (this.params.azDeg * Math.PI) / 180;
    // локальная рамка пушки: X = east, Y = up, Z = north
    const dir = new THREE.Vector3(Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)).normalize();
    this.barrelPivot.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);

    this.aimRay.geometry.setFromPoints([dir.clone().multiplyScalar(0.016), dir.clone().multiplyScalar(0.065)]);
    this.aimRay.visible = this.phase === 'aim';
    if (this.aimRay.parent !== this.cannonGroup) this.cannonGroup.add(this.aimRay);
  }

  // ---------- выстрел ----------

  fire(): void {
    if (!this.origin || !this.target) return;
    if (this.phase !== 'aim') return;

    const originLL: LatLon = { lat: this.origin.lat, lon: this.origin.lon };
    const targetLL: LatLon = { lat: this.target.lat, lon: this.target.lon };

    const shot = simulateShot(originLL, targetLL, { ...this.params }, 'full', MOON_POS_KM);
    this.result = shot;

    this.flightPoints = shot.flight.points.map((p) => p.clone().multiplyScalar(KM));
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
    this.projectile.position.copy(this.flightPoints[0]);
    this.aimRay.visible = false;
    this.impactMarker.visible = false;

    this.animating = true;
    this.setPhase('flight');
  }

  private finishFlight(): void {
    this.animating = false;
    this.projectile.visible = false;
    if (!this.result || !this.target || !this.origin) return;

    // идеальная баллистика
    const ideal = solveIdeal(
      { lat: this.origin.lat, lon: this.origin.lon },
      { lat: this.target.lat, lon: this.target.lon },
      { minSpeed: 0.5, maxSpeed: 12 }
    );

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
      this.impactMarker.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(frame.east, frame.up, frame.north));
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
    } else if (this.result.flight.outcome === 'moon') {
      // финальная камера у Луны, но Луна смещена влево — по центру откроется карточка результата
      const moonPos = this.moonMesh.position.clone();
      const camDir = new THREE.Vector3(0.5, 0.55, 0.67).normalize();
      const dist = 1.7;
      this.camera.position.copy(moonPos).addScaledVector(camDir, dist);
      const forward = moonPos.clone().sub(this.camera.position).normalize();
      const right = new THREE.Vector3().crossVectors(forward, new THREE.Vector3(0, 1, 0)).normalize();
      this.controls.target.copy(moonPos).addScaledVector(right, dist * 0.34);
      this.controls.update();
    } else {
      // снаряд ушёл: отдаляемся и показываем Землю целиком, слева от карточки результата
      const dist = 6.2;
      this.camera.position.set(0, 1.4, dist);
      this.controls.target.set(dist * 0.18, 0, 0);
      this.controls.update();
    }

    this.setPhase('result');
    this.onResult?.(this.result, ideal);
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
    this.camera.position.copy(pos.clone().addScaledVector(up, 0.16));
    this.controls.update();
    this.aimRay.visible = true;
    this.setPhase('aim');
    void this.addDetailPatch(this.origin);
    if (this.target) void this.addDetailPatch(this.target);
  }

  // ---------- цикл ----------

  private tick(): void {
    const dt = Math.min(this.clock.getDelta(), 0.1);

    if (this.animating) {
      if (this.timeScale > 0) {
        this.flightT += dt * this.playRate * this.timeScale;
      }
      const t = Math.min(this.flightT, this.flightEndT);
      const { pos, idx, pathKm } = this.sampleAt(t);
      this.projectile.position.copy(pos);
      this.actualTrailGeom.setDrawRange(0, Math.max(2, idx + 1));

      const altKm = Math.max(0, pos.length() - DISPLAY_R) * R_EARTH;
      const distTargetKm = this.target
        ? pos.distanceTo(latLonToVec3(this.target.lat, this.target.lon, DISPLAY_R)) * R_EARTH
        : 0;
      this.onFlight?.({
        t,
        altKm,
        distTargetKm,
        pathKm,
        toMoonKm: pos.distanceTo(this.moonMesh.position) * R_EARTH,
        paused: this.timeScale === 0,
      });

      // камера-сопровождение
      const r = pos.length();
      const dir = pos.clone().normalize();
      const desired = pos.clone().addScaledVector(dir, 0.1 + r * 0.3);
      this.camera.position.lerp(desired, 1 - Math.pow(0.0015, dt));
      this.controls.target.lerp(pos, 1 - Math.pow(0.0015, dt));
      this.camera.lookAt(pos);

      if (this.flightT >= this.flightEndT) this.finishFlight();
    } else {
      this.controls.update();
    }

    this.renderer.render(this.scene, this.camera);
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
    this.controls.enabled = phase !== 'flight';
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
      distanceKm: distanceKm({ lat: this.origin.lat, lon: this.origin.lon }, { lat: this.target.lat, lon: this.target.lon }),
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
