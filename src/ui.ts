import { CITIES, randomCity } from './cities';
import { formatDuration, formatKm } from './geo';
import { TIME_SCALES, type FlightHud, type Game, type Phase } from './game';
import { MAX_PATH_KM, outcomeLabel, type ShotParams, type ShotResult } from './ballistics';

export class Ui {
  private startScreen: HTMLDivElement;
  private originSelect: HTMLSelectElement;
  private targetSelect: HTMLSelectElement;
  private loadingBox: HTMLDivElement;
  private loadingBar: HTMLDivElement;
  private loadingText: HTMLDivElement;
  private infoBox: HTMLDivElement;
  private controlsBox: HTMLDivElement;
  private flightBox: HTMLDivElement;
  private resultScreen: HTMLDivElement;

  private speedInput: HTMLInputElement;
  private speedNum: HTMLInputElement;
  private elevInput: HTMLInputElement;
  private elevNum: HTMLInputElement;
  private azInput: HTMLInputElement;
  private azNum: HTMLInputElement;
  private fireBtn: HTMLButtonElement;

  private flT!: HTMLElement;
  private flAlt!: HTMLElement;
  private flDist!: HTMLElement;
  private flPath!: HTMLElement;
  private flMoon!: HTMLElement;
  private tsButtons: HTMLButtonElement[] = [];

  private params: ShotParams = { speed: 6.5, elevDeg: 45, azDeg: 0 };

  constructor(private game: Game) {
    const root = document.getElementById('ui')!;
    root.innerHTML = `
      <div class="topbar">
        <div class="brand">ГЛОБУС&nbsp;·&nbsp;ПУШКА</div>
        <div class="attrib">Imagery © Esri, Maxar, Earthstar Geographics</div>
      </div>

      <div class="info-box hidden" id="info-box"></div>

      <div class="controls hidden" id="controls">
        <div class="row">
          <label>Сила заряда</label>
          <div class="val"><input type="range" id="speed" min="0.5" max="12" step="0.001"><input type="number" id="speed-n" min="0.5" max="12" step="0.001"><span class="unit">км/с</span></div>
        </div>
        <div class="row">
          <label>Угол к горизонту</label>
          <div class="val"><input type="range" id="elev" min="0" max="89" step="0.05"><input type="number" id="elev-n" min="0" max="89" step="0.05"><span class="unit">°</span></div>
        </div>
        <div class="row">
          <label>Азимут (от севера)</label>
          <div class="val"><input type="range" id="az" min="0" max="360" step="0.05"><input type="number" id="az-n" min="0" max="360" step="0.05"><span class="unit">°</span></div>
        </div>
        <button id="fire" class="fire">ЗАЛП</button>
        <div class="hint">Колесо мыши — зум, ЛКМ — вращение глобуса. Залп не засчитывается, если снаряд прошёл больше двух экваторов (${formatKm(MAX_PATH_KM)}).</div>
      </div>

      <div class="flight hidden" id="flight">
        <div class="fl-title">Снаряд в полёте</div>
        <div class="fl-line"><span>время</span><b id="fl-t">—</b></div>
        <div class="fl-line"><span>высота</span><b id="fl-alt">—</b></div>
        <div class="fl-line"><span>до цели</span><b id="fl-dist">—</b></div>
        <div class="fl-line"><span>путь</span><b id="fl-path">—</b></div>
        <div class="fl-line"><span>до Луны</span><b id="fl-moon">—</b></div>
        <div class="ts-row" id="ts-row"></div>
      </div>

      <div class="result hidden" id="result"></div>

      <div class="loading" id="loading">
        <div class="loading-card">
          <div class="loading-title">Загрузка спутниковых снимков</div>
          <div class="bar"><div id="bar-fill"></div></div>
          <div class="loading-text" id="loading-text">…</div>
        </div>
      </div>

      <div class="start" id="start">
        <div class="start-card">
          <h1>ГЛОБУС-ПУШКА</h1>
          <p class="sub">Выбери позицию пушки и город-цель. Затем задай силу заряда, угол и азимут — и посмотри, насколько точен твой баллистический расчёт.</p>
          <div class="field">
            <label for="origin">Позиция пушки</label>
            <select id="origin"></select>
          </div>
          <div class="field">
            <label for="target">Город-цель</label>
            <select id="target"></select>
          </div>
          <div class="start-actions">
            <button class="ghost" id="randomize">🎲 Случайная пара</button>
            <button class="primary" id="deploy">Занять позицию</button>
          </div>
        </div>
      </div>
    `;

    const q = <T extends HTMLElement>(sel: string) => root.querySelector(sel) as T;
    this.startScreen = q<HTMLDivElement>('#start');
    this.originSelect = q<HTMLSelectElement>('#origin');
    this.targetSelect = q<HTMLSelectElement>('#target');
    this.loadingBox = q<HTMLDivElement>('#loading');
    this.loadingBar = q<HTMLDivElement>('#bar-fill');
    this.loadingText = q<HTMLDivElement>('#loading-text');
    this.infoBox = q<HTMLDivElement>('#info-box');
    this.controlsBox = q<HTMLDivElement>('#controls');
    this.flightBox = q<HTMLDivElement>('#flight');
    this.resultScreen = q<HTMLDivElement>('#result');

    this.speedInput = q<HTMLInputElement>('#speed');
    this.speedNum = q<HTMLInputElement>('#speed-n');
    this.elevInput = q<HTMLInputElement>('#elev');
    this.elevNum = q<HTMLInputElement>('#elev-n');
    this.azInput = q<HTMLInputElement>('#az');
    this.azNum = q<HTMLInputElement>('#az-n');
    this.fireBtn = q<HTMLButtonElement>('#fire');

    this.flT = q<HTMLElement>('#fl-t');
    this.flAlt = q<HTMLElement>('#fl-alt');
    this.flDist = q<HTMLElement>('#fl-dist');
    this.flPath = q<HTMLElement>('#fl-path');
    this.flMoon = q<HTMLElement>('#fl-moon');

    this.buildTimeScaleButtons(q<HTMLElement>('#ts-row'));
    this.fillCitySelects();
    this.wire();
    this.syncInputs(game.getParams());

    game.onPhase = (phase) => this.onPhase(phase);
    game.onWorldProgress = (p) => this.showProgress(`Мир ${p.loaded}/${p.total} тайлов`, p.loaded / p.total);
    game.onRegionProgress = (p) => this.showProgress(`Регион ${p.loaded}/${p.total} тайлов`, p.loaded / p.total);
    game.onFlight = (hud) => this.renderFlight(hud);
    game.onResult = (result, ideal) => this.showResult(result, ideal);
    game.onError = (msg) => {
      this.loadingText.textContent = msg;
    };
  }

  private buildTimeScaleButtons(host: HTMLElement): void {
    host.innerHTML = '';
    this.tsButtons = TIME_SCALES.map((scale) => {
      const b = document.createElement('button');
      b.className = 'ts-btn' + (scale === 1 ? ' active' : '');
      b.textContent = scale === 0 ? '⏸' : `×${scale}`;
      b.title = scale === 0 ? 'Пауза' : `Ускорение времени ×${scale}`;
      b.addEventListener('click', () => {
        this.game.setTimeScale(scale);
        for (const btn of this.tsButtons) btn.classList.remove('active');
        b.classList.add('active');
      });
      host.appendChild(b);
      return b;
    });
  }

  private fillCitySelects(): void {
    const html = CITIES.map((c, i) => `<option value="${i}">${c.name} — ${c.country}</option>`).join('');
    this.originSelect.innerHTML = html;
    this.targetSelect.innerHTML = html;
    this.originSelect.value = String(Math.max(0, CITIES.findIndex((c) => c.name === 'Москва')));
    this.targetSelect.value = String(Math.max(0, CITIES.findIndex((c) => c.name === 'Токио')));
  }

  /** Показать в полях актуальные параметры залпа */
  private syncInputs(p: ShotParams): void {
    const fmt = (v: number) => String(Math.round(v * 1000) / 1000);
    this.speedInput.value = fmt(p.speed);
    this.speedNum.value = fmt(p.speed);
    this.elevInput.value = fmt(p.elevDeg);
    this.elevNum.value = fmt(p.elevDeg);
    this.azInput.value = fmt(p.azDeg);
    this.azNum.value = fmt(p.azDeg);
    this.params = { ...p };
    this.game.setParams(this.params);
  }

  private wire(): void {
    const sync = (range: HTMLInputElement, num: HTMLInputElement, key: keyof ShotParams) => {
      const apply = (v: number) => {
        const clamped = Math.min(Number(range.max), Math.max(Number(range.min), v));
        range.value = String(clamped);
        num.value = String(clamped);
        this.params = { ...this.params, [key]: clamped };
        this.game.setParams(this.params);
        this.renderInfo();
      };
      range.addEventListener('input', () => apply(Number(range.value)));
      num.addEventListener('input', () => apply(Number(num.value)));
    };
    sync(this.speedInput, this.speedNum, 'speed');
    sync(this.elevInput, this.elevNum, 'elevDeg');
    sync(this.azInput, this.azNum, 'azDeg');

    this.fireBtn.addEventListener('click', () => this.game.fire());

    document.getElementById('randomize')!.addEventListener('click', () => {
      const origin = randomCity();
      const target = randomCity(origin);
      this.originSelect.value = String(CITIES.indexOf(origin));
      this.targetSelect.value = String(CITIES.indexOf(target));
    });

    document.getElementById('deploy')!.addEventListener('click', async () => {
      const origin = CITIES[Number(this.originSelect.value)];
      let target = CITIES[Number(this.targetSelect.value)];
      if (target.name === origin.name) {
        target = randomCity(origin);
        this.targetSelect.value = String(CITIES.indexOf(target));
      }
      this.startScreen.classList.add('hidden');
      this.loadingBox.classList.add('hidden');
      try {
        await this.game.setLocation(origin, target);
        this.syncInputs(this.game.getParams());
      } catch (e) {
        console.error(e);
      }
    });
  }

  private onPhase(phase: Phase): void {
    const aiming = phase === 'aim';
    this.controlsBox.classList.toggle('hidden', !aiming);
    this.infoBox.classList.toggle('hidden', phase === 'setup' || phase === 'loading');
    this.flightBox.classList.toggle('hidden', phase !== 'flight');
    if (phase === 'loading') this.loadingBox.classList.remove('hidden');
    if (phase === 'aim') {
      this.loadingBox.classList.add('hidden');
      this.fireBtn.disabled = false;
      this.syncInputs(this.game.getParams());
      const active = this.tsButtons[1];
      this.tsButtons.forEach((b) => b.classList.toggle('active', b === active));
      this.game.setTimeScale(1);
    }
    if (phase === 'flight') this.fireBtn.disabled = true;
    if (phase === 'setup') {
      this.loadingBox.classList.add('hidden');
      this.startScreen.classList.remove('hidden');
    }
    this.renderInfo();
  }

  private showProgress(text: string, frac: number): void {
    if (this.game.phase !== 'loading' && this.game.phase !== 'setup') {
      // догрузка локальных тайлов не должна перекрывать игру
      this.loadingBox.classList.add('hidden');
      return;
    }
    this.loadingBox.classList.remove('hidden');
    this.loadingText.textContent = text;
    this.loadingBar.style.width = `${Math.round(frac * 100)}%`;
  }

  private renderInfo(): void {
    const info = this.game.getInfo();
    const origin = this.game.getOrigin();
    const target = this.game.getTarget();
    if (!info || !origin || !target) return;
    this.infoBox.innerHTML = `
      <div class="info-line"><span class="k">Пушка</span><span class="v">${origin.name}</span></div>
      <div class="info-line"><span class="k">Цель</span><span class="v accent">${target.name}</span></div>
      <div class="info-line"><span class="k">Дистанция</span><span class="v">${formatKm(info.distanceKm)}</span></div>
      <div class="info-line"><span class="k">Пеленг</span><span class="v">${info.bearingDeg.toFixed(1)}°</span></div>
    `;
  }

  private renderFlight(hud: FlightHud): void {
    this.flT.textContent = formatDuration(hud.t) + (hud.paused ? ' (пауза)' : '');
    this.flAlt.textContent = `${hud.altKm.toFixed(1)} км`;
    this.flDist.textContent = formatKm(hud.distTargetKm);
    this.flPath.textContent = `${formatKm(hud.pathKm)} / ${formatKm(MAX_PATH_KM)}`;
    this.flPath.classList.toggle('over', hud.pathKm > MAX_PATH_KM);
    this.flMoon.textContent = formatKm(hud.toMoonKm);
  }

  private showResult(result: ShotResult, ideal: ShotResult): void {
    const outcome = outcomeLabel(result.flight.outcome);
    const valid = result.valid;
    const { score, grade } = valid
      ? this.game.score(result.missKm)
      : { score: 0, grade: { title: '', note: '' } };

    const head = valid
      ? `<div class="score">${score}<span>/100</span></div>
         <div class="grade">${grade.title}</div>
         <div class="grade-note">${grade.note}</div>
         <div class="miss">Промах: <b>${formatKm(result.missKm)}</b></div>`
      : `<div class="score invalid">Не засчитано</div>
         <div class="grade">${outcome.title}</div>
         <div class="grade-note">${outcome.note}</div>
         <div class="miss">Пройдено: <b>${formatKm(result.flight.pathKm)}</b></div>`;

    const dSpeed = result.params.speed - ideal.params.speed;
    const dElev = result.params.elevDeg - ideal.params.elevDeg;
    const dAz = (((result.params.azDeg - ideal.params.azDeg + 540) % 360) - 180);
    const idealMissText = isFinite(ideal.missKm) ? formatKm(ideal.missKm) : '—';

    this.resultScreen.innerHTML = `
      <div class="result-card">
        ${head}
        <table class="cmp">
          <thead><tr><th></th><th>Твой залп</th><th>Идеальный</th><th>Δ</th></tr></thead>
          <tbody>
            <tr><td>Скорость</td><td>${result.params.speed.toFixed(3)} км/с</td><td>${ideal.params.speed.toFixed(3)} км/с</td><td>${dSpeed >= 0 ? '+' : ''}${dSpeed.toFixed(3)}</td></tr>
            <tr><td>Угол</td><td>${result.params.elevDeg.toFixed(2)}°</td><td>${ideal.params.elevDeg.toFixed(2)}°</td><td>${dElev >= 0 ? '+' : ''}${dElev.toFixed(2)}°</td></tr>
            <tr><td>Азимут</td><td>${result.params.azDeg.toFixed(2)}°</td><td>${ideal.params.azDeg.toFixed(2)}°</td><td>${dAz >= 0 ? '+' : ''}${dAz.toFixed(2)}°</td></tr>
            <tr><td>Время полёта</td><td>${formatDuration(result.flight.tImpact)}</td><td>${formatDuration(ideal.flight.tImpact)}</td><td></td></tr>
            <tr><td>Апогей</td><td>${Math.round(result.flight.apogeeKm)} км</td><td>${Math.round(ideal.flight.apogeeKm)} км</td><td></td></tr>
            <tr><td>Путь</td><td>${formatKm(result.flight.pathKm)}</td><td>${formatKm(ideal.flight.pathKm)}</td><td></td></tr>
          </tbody>
        </table>
        <div class="legend">
          <span><i class="sw orange"></i>твоя траектория</span>
          <span><i class="sw green"></i>идеальная баллистика (промах ${idealMissText})</span>
        </div>
        <div class="result-actions">
          <button class="ghost" id="result-again">Ещё залп</button>
          <button class="primary" id="result-new">Новая позиция</button>
        </div>
      </div>
    `;
    this.resultScreen.classList.remove('hidden');

    document.getElementById('result-again')!.addEventListener('click', () => {
      this.resultScreen.classList.add('hidden');
      this.game.resetToAim();
    });
    document.getElementById('result-new')!.addEventListener('click', () => {
      this.resultScreen.classList.add('hidden');
      this.startScreen.classList.remove('hidden');
      this.infoBox.classList.add('hidden');
      this.controlsBox.classList.add('hidden');
    });
  }
}
