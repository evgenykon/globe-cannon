import { CITIES, randomCity, type City } from './cities';
import { formatDuration, formatKm } from './geo';
import type { Game, Phase } from './game';
import type { ShotParams, ShotResult } from './ballistics';

export class Ui {
  private startScreen: HTMLDivElement;
  private originSelect: HTMLSelectElement;
  private targetSelect: HTMLSelectElement;
  private loadingBox: HTMLDivElement;
  private loadingBar: HTMLDivElement;
  private loadingText: HTMLDivElement;
  private hud: HTMLDivElement;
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
          <div class="val"><input type="range" id="speed" min="0.5" max="12" step="0.01"><input type="number" id="speed-n" min="0.5" max="12" step="0.01"><span class="unit">км/с</span></div>
        </div>
        <div class="row">
          <label>Угол к горизонту</label>
          <div class="val"><input type="range" id="elev" min="5" max="89" step="0.1"><input type="number" id="elev-n" min="5" max="89" step="0.1"><span class="unit">°</span></div>
        </div>
        <div class="row">
          <label>Азимут (от севера)</label>
          <div class="val"><input type="range" id="az" min="0" max="360" step="0.1"><input type="number" id="az-n" min="0" max="360" step="0.1"><span class="unit">°</span></div>
        </div>
        <button id="fire" class="fire">ЗАЛП</button>
        <div class="hint">Колесо мыши — зум, ЛКМ — вращение глобуса. Пеленг на цель показан выше.</div>
      </div>

      <div class="flight hidden" id="flight"></div>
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
    this.hud = q<HTMLDivElement>('#ui');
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

    this.fillCitySelects();
    this.wire();

    game.onPhase = (phase) => this.onPhase(phase);
    game.onWorldProgress = (p) => this.showProgress(`Мир ${p.loaded}/${p.total} тайлов`, p.loaded / p.total);
    game.onRegionProgress = (p) => this.showProgress(`Регион ${p.loaded}/${p.total} тайлов`, p.loaded / p.total);
    game.onFlight = (h) => this.renderFlight(h.t, h.altKm, h.distKm);
    game.onResult = (result, ideal) => this.showResult(result, ideal);
    game.onError = (msg) => {
      this.loadingText.textContent = msg;
    };
  }

  private fillCitySelects(): void {
    const html = CITIES.map(
      (c, i) => `<option value="${i}">${c.name} — ${c.country}</option>`
    ).join('');
    this.originSelect.innerHTML = html;
    this.targetSelect.innerHTML = html;
    this.setSelectCity(this.originSelect, CITIES.findIndex((c) => c.name === 'Москва'));
    this.setSelectCity(this.targetSelect, CITIES.findIndex((c) => c.name === 'Токио'));
  }

  private setSelectCity(select: HTMLSelectElement, index: number): void {
    select.value = String(index);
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

    this.fireBtn.addEventListener('click', () => {
      this.game.fire();
    });

    const randomBtn = document.getElementById('randomize')!;
    const deployBtn = document.getElementById('deploy')!;

    randomBtn.addEventListener('click', () => {
      const origin = randomCity();
      const target = randomCity(origin);
      this.setSelectCity(this.originSelect, CITIES.indexOf(origin));
      this.setSelectCity(this.targetSelect, CITIES.indexOf(target));
    });

    deployBtn.addEventListener('click', async () => {
      const origin = CITIES[Number(this.originSelect.value)];
      let target = CITIES[Number(this.targetSelect.value)];
      if (target.name === origin.name) {
        target = randomCity(origin);
        this.setSelectCity(this.targetSelect, CITIES.indexOf(target));
      }
      this.startScreen.classList.add('hidden');
      this.game
        .setLocation(origin, target)
        .then(() => {
          this.params = {
            speed: Number(this.speedInput.value),
            elevDeg: Number(this.elevInput.value),
            azDeg: Number(this.azInput.value),
          };
          this.game.setParams(this.params);
        })
        .catch((e) => console.error(e));
    });

    document.getElementById('result-new')?.addEventListener('click', () => {
      this.resultScreen.classList.add('hidden');
      this.startScreen.classList.remove('hidden');
    });
    document.getElementById('result-again')?.addEventListener('click', () => {
      this.resultScreen.classList.add('hidden');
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
    }
    if (phase === 'flight') this.fireBtn.disabled = true;
    if (phase === 'setup') {
      this.loadingBox.classList.add('hidden');
      this.startScreen.classList.remove('hidden');
    }
    this.renderInfo();
  }

  private showProgress(text: string, frac: number): void {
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

  private renderFlight(t: number, altKm: number, distKm: number): void {
    this.flightBox.innerHTML = `
      <div class="fl-title">Снаряд в полёте</div>
      <div class="fl-line"><span>время</span><b>${formatDuration(t)}</b></div>
      <div class="fl-line"><span>высота</span><b>${altKm.toFixed(1)} км</b></div>
      <div class="fl-line"><span>до цели</span><b>${formatKm(distKm)}</b></div>
    `;
  }

  private showResult(result: ShotResult, ideal: ShotResult): void {
    const { score, grade } = this.game.score(result.missKm);
    const idealRow = ideal.params;
    const dSpeed = result.params.speed - idealRow.speed;
    const dElev = result.params.elevDeg - idealRow.elevDeg;
    const dAz = ((result.params.azDeg - idealRow.azDeg + 540) % 360) - 180;
    const missText = isFinite(result.missKm) ? formatKm(result.missKm) : 'снаряд не вернулся';
    const idealMissText = isFinite(ideal.missKm) ? formatKm(ideal.missKm) : '—';

    this.resultScreen.innerHTML = `
      <div class="result-card">
        <div class="score">${score}<span>/100</span></div>
        <div class="grade">${grade.title}</div>
        <div class="grade-note">${grade.note}</div>
        <div class="miss">Промах: <b>${missText}</b></div>

        <table class="cmp">
          <thead><tr><th></th><th>Твой залп</th><th>Идеальный</th><th>Δ</th></tr></thead>
          <tbody>
            <tr><td>Скорость</td><td>${result.params.speed.toFixed(2)} км/с</td><td>${idealRow.speed.toFixed(2)} км/с</td><td>${dSpeed >= 0 ? '+' : ''}${dSpeed.toFixed(2)}</td></tr>
            <tr><td>Угол</td><td>${result.params.elevDeg.toFixed(1)}°</td><td>${idealRow.elevDeg.toFixed(1)}°</td><td>${dElev >= 0 ? '+' : ''}${dElev.toFixed(1)}°</td></tr>
            <tr><td>Азимут</td><td>${result.params.azDeg.toFixed(1)}°</td><td>${idealRow.azDeg.toFixed(1)}°</td><td>${dAz >= 0 ? '+' : ''}${dAz.toFixed(1)}°</td></tr>
            <tr><td>Время полёта</td><td>${formatDuration(result.flight.tImpact)}</td><td>${formatDuration(ideal.flight.tImpact)}</td><td></td></tr>
            <tr><td>Апогей</td><td>${Math.round(result.flight.apogeeKm)} км</td><td>${Math.round(ideal.flight.apogeeKm)} км</td><td></td></tr>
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
    });
    document.getElementById('result-new')!.addEventListener('click', () => {
      this.resultScreen.classList.add('hidden');
      this.startScreen.classList.remove('hidden');
    });
    void this.hud;
  }

  getCityFromSelects(): { origin: City; target: City } {
    return {
      origin: CITIES[Number(this.originSelect.value)],
      target: CITIES[Number(this.targetSelect.value)],
    };
  }
}
