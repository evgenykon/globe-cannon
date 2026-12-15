import { CITIES, type City } from './cities';
import { formatDuration, formatKm } from './geo';
import { GOLF_HIT_KM, golfMultiplier, TIME_SCALES, type DeliveryRow, type FlightHud, type Game, type GameMode, type LandingInfo, type Phase } from './game';
import { MAX_PATH_KM, type ShotParams, type ShotResult } from './ballistics';

export class Ui {
  private startScreen: HTMLDivElement;
  private baseSelect: HTMLSelectElement;
  private countRow: HTMLDivElement;
  private loadingBox: HTMLDivElement;
  private loadingBar: HTMLDivElement;
  private loadingText: HTMLDivElement;
  private infoBox: HTMLDivElement;
  private controlsBox: HTMLDivElement;
  private flightBox: HTMLDivElement;
  private banner: HTMLDivElement;
  private toast: HTMLDivElement;
  private resultScreen: HTMLDivElement;

  private speedInput: HTMLInputElement;
  private speedNum: HTMLInputElement;
  private elevInput: HTMLInputElement;
  private elevNum: HTMLInputElement;
  private azInput: HTMLInputElement;
  private azNum: HTMLInputElement;
  private fireBtn: HTMLButtonElement;

  private camsEl!: HTMLElement;
  private zoomVal!: HTMLElement;
  private flT!: HTMLElement;
  private flAlt!: HTMLElement;
  private flDist!: HTMLElement;
  private flPath!: HTMLElement;
  private flMoon!: HTMLElement;
  private tsButtons: HTMLButtonElement[] = [];

  private params: ShotParams = { speed: 6.5, elevDeg: 45, azDeg: 0 };
  private gameMode: GameMode = 'scatter';
  private modeButtons: HTMLButtonElement[] = [];

  constructor(private game: Game) {
    const root = document.getElementById('ui')!;
    root.innerHTML = `
      <div class="topbar">
        <div class="brand">ГЛОБАЛЬНАЯ&nbsp;ДОСТАВКА</div>
        <div class="attrib">Imagery © Esri, Maxar, Earthstar Geographics</div>
      </div>

      <div class="banner hidden" id="banner"></div>
      <div class="left-col">
      <div class="info-box hidden" id="info-box"></div>

      <div class="controls hidden" id="controls">
        <div class="row">
          <label>Скорость вылета</label>
          <div class="val"><input type="range" id="speed" min="1" max="12" step="0.001"><input type="number" id="speed-n" min="1" max="12" step="0.001"><span class="unit">км/с</span></div>
        </div>
        <div class="row">
          <label>Угол к горизонту</label>
          <div class="val"><input type="range" id="elev" min="0" max="89" step="0.05"><input type="number" id="elev-n" min="0" max="89" step="0.05"><span class="unit">°</span></div>
        </div>
        <div class="row">
          <label>Направление<button id="az-link" class="az-link" title="Держать камеру по направлению ствола" aria-pressed="false"><svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><circle cx="8" cy="8" r="5.2" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M8 1.4v2.6M8 12v2.6M1.4 8h2.6M12 8h2.6" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/><circle cx="8" cy="8" r="1.3" fill="currentColor"/></svg></button></label>
          <div class="val"><input type="range" id="az" min="-180" max="180" step="0.05"><input type="number" id="az-n" min="-180" max="180" step="0.05"><span class="unit">°</span></div>
        </div>
        <button id="fire" class="fire"><span class="fire-ico">📦</span>ВЫСЛАТЬ</button>
      </div>
      </div>

      <div class="cams hidden" id="cams">
        <button data-cam="side" title="Вид сбоку">◧</button>
        <button data-cam="far" title="Вид издалека (с орбиты)">🌍</button>
        <button data-cam="parcel" title="Вид из посылки">📦</button>
        <button data-cam="launch" title="Вид с точки старта">🚀</button>
        <button data-cam="finish" title="Вид с точки финиша">🎯</button>
      </div>

      <div class="landing hidden" id="landing">
        <div class="land-card">
          <div class="land-title" id="land-title"></div>
          <div class="land-city" id="land-city"></div>
          <div class="land-stats" id="land-stats"></div>
          <div class="land-advice" id="land-advice"></div>
          <button id="land-next" class="fire"></button>
        </div>
      </div>

      <div class="fpv hidden" id="fpv"><div class="fpv-box"></div></div>

      <div class="zoom-hud" id="zoom-hud"><span>зум</span><b id="zoom-val">—</b></div>

      <div class="flight hidden" id="flight">
        <div class="fl-title">Посылка в полёте</div>
        <div class="fl-line"><span>время</span><b id="fl-t">—</b></div>
        <div class="fl-line"><span>высота</span><b id="fl-alt">—</b></div>
        <div class="fl-line"><span>до получателя</span><b id="fl-dist">—</b></div>
        <div class="fl-line"><span>путь</span><b id="fl-path">—</b></div>
        <div class="fl-line"><span>до Луны</span><b id="fl-moon">—</b></div>
        <div class="ts-row" id="ts-row"></div>
      </div>

      <div class="toast hidden" id="toast"></div>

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
          <h1>ГЛОБАЛЬНАЯ ДОСТАВКА</h1>
          <p class="sub">Выбери базу — оттуда уходят все посылки. Дальше приходят адреса по всему миру: наводи, задавай скорость вылета, угол и направление, отправляй. В конце раунда — таблица отклонений и сумма баллов.</p>
          <div class="field">
            <label for="base">База отправки</label>
            <select id="base"></select>
          </div>
          <div class="field">
            <label>Тип игры</label>
            <div class="seg" id="count-row"></div>
          </div>
          <div class="start-actions">
            <button class="ghost" id="random-base">🎲 Случайная база</button>
            <button class="primary" id="begin">Начать раунд</button>
          </div>
        </div>
      </div>
    `;

    const q = <T extends HTMLElement>(sel: string) => root.querySelector(sel) as T;
    this.startScreen = q<HTMLDivElement>('#start');
    this.baseSelect = q<HTMLSelectElement>('#base');
    this.countRow = q<HTMLDivElement>('#count-row');
    this.loadingBox = q<HTMLDivElement>('#loading');
    this.loadingBar = q<HTMLDivElement>('#bar-fill');
    this.loadingText = q<HTMLDivElement>('#loading-text');
    this.zoomVal = q<HTMLElement>('#zoom-val');
    this.infoBox = q<HTMLDivElement>('#info-box');
    this.controlsBox = q<HTMLDivElement>('#controls');
    this.flightBox = q<HTMLDivElement>('#flight');
    this.banner = q<HTMLDivElement>('#banner');
    this.toast = q<HTMLDivElement>('#toast');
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
    this.buildCountButtons();
    this.fillBaseSelect();
    this.wire();
    this.syncInputs(game.getParams());

    game.onPhase = (phase) => this.onPhase(phase);
    game.onWorldProgress = (p) => this.showProgress(`Мир ${p.loaded}/${p.total} тайлов`, p.loaded / p.total);
    game.onRegionProgress = (p) => this.showProgress(`Регион ${p.loaded}/${p.total} тайлов`, p.loaded / p.total);
    game.onFlight = (hud) => this.renderFlight(hud);
    game.onControlsChanged = (p) => this.syncInputs(p);
    game.onZoom = (spanKm) => { this.zoomVal.textContent = formatKm(spanKm); };
    game.onLanding = (info) => this.showLanding(info);
    document.getElementById('land-next')!.addEventListener('click', () => {
      (document.getElementById('landing') as HTMLElement).classList.add('hidden');
      game.nextFromModal();
    });
    game.onCamMode = (mode) => {
      (document.getElementById('fpv') as HTMLElement).classList.toggle('hidden', mode !== 'parcel');
      this.camsEl.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.getAttribute('data-cam') === mode));
    };
    game.onMessage = (text, index, total) => this.showBanner(text, index, total);
    game.onDelivery = (row, ideal) => this.showToast(row, ideal);
    game.onRoundEnd = (rows, total) => this.showRoundEnd(rows, total);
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

  private buildCountButtons(): void {
    this.countRow.innerHTML = '';
    const modes: [GameMode, string, string][] = [
      ['scatter', 'Разбрасывание', 'Пять разных городов — по одной посылке в каждый'],
      ['golf', 'Гольф', `Одна цель. Каждый следующий удар — с места прошлого падения, попадание в ${GOLF_HIT_KM} км`],
    ];
    this.modeButtons = modes.map(([mode, label, title]) => {
      const b = document.createElement('button');
      b.className = 'seg-btn' + (mode === this.gameMode ? ' active' : '');
      b.textContent = label;
      b.title = title;
      b.addEventListener('click', () => {
        this.gameMode = mode;
        for (const btn of this.modeButtons) btn.classList.toggle('active', btn === b);
      });
      this.countRow.appendChild(b);
      return b;
    });
  }


  private fillBaseSelect(): void {
    this.baseSelect.innerHTML = CITIES.map((c, i) => `<option value="${i}">${c.name} — ${c.country}</option>`).join('');
    // база по умолчанию — случайный город из списка
    this.baseSelect.value = String(Math.floor(Math.random() * CITIES.length));
  }

  /** Показать в полях актуальные параметры запуска */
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

    const azLink = document.getElementById('az-link') as HTMLButtonElement;
    azLink.addEventListener('click', () => {
      const on = !this.game.azLinked;
      this.game.setAzLink(on);
      azLink.classList.toggle('on', on);
      azLink.setAttribute('aria-pressed', String(on));
    });
    // кнопка нужна только когда камера рядом с пушкой
    window.setInterval(() => {
      azLink.classList.toggle('show', this.game.isNearBase() && this.game.phase === 'aim');
    }, 250);

    this.fireBtn.addEventListener('click', () => this.game.fire());
    this.infoBox.addEventListener('click', (e) => {
      const el = e.target as HTMLElement;
      if (el.closest('#to-base')) this.game.focusBase();
      else if (el.closest('#to-target')) this.game.focusTarget();
      else if (el.closest('#look-target')) this.game.lookAtTarget();
    });
    this.camsEl = document.getElementById('cams')!;
    this.camsEl.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-cam') as 'side' | 'far' | 'parcel' | 'launch' | 'finish';
        this.game.setFlightCamMode(mode);
        this.camsEl.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      });
    });

    document.getElementById('random-base')!.addEventListener('click', () => {
      const i = Math.floor(Math.random() * CITIES.length);
      this.baseSelect.value = String(i);
    });

    document.getElementById('begin')!.addEventListener('click', async () => {
      const base: City = CITIES[Number(this.baseSelect.value)];
      this.startScreen.classList.add('hidden');
      this.loadingBox.classList.add('hidden');
      try {
        await this.game.startRound(base, this.gameMode);
        this.syncInputs(this.game.getParams());
      } catch (e) {
        console.error(e);
      }
    });
  }

  private onPhase(phase: Phase): void {
    const aiming = phase === 'aim';
    this.controlsBox.classList.toggle('hidden', !aiming);
    this.infoBox.classList.toggle('hidden', phase === 'setup' || phase === 'loading' || phase === 'result');
    this.flightBox.classList.toggle('hidden', phase !== 'flight');
    this.camsEl.classList.toggle('hidden', phase !== 'flight');
    if (phase !== 'flight') (document.getElementById('fpv') as HTMLElement)?.classList.add('hidden');
    if (phase === 'flight') {
      this.camsEl.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.getAttribute('data-cam') === 'side'));
    }
    if (phase === 'loading') this.loadingBox.classList.remove('hidden');
    if (phase === 'aim') {
      this.loadingBox.classList.add('hidden');
      this.fireBtn.disabled = false;
      this.syncInputs(this.game.getParams());
      const active = this.tsButtons[1];
      this.tsButtons.forEach((b) => b.classList.toggle('active', b === active));
      this.game.setTimeScale(1);
      this.toast.classList.add('hidden');
    }
    if (phase === 'flight') this.fireBtn.disabled = true;
    if (phase === 'flight' || phase === 'delivery' || phase === 'result') this.banner.classList.add('hidden');
    if (phase === 'result') this.toast.classList.add('hidden');
    if (phase === 'setup') {
      this.loadingBox.classList.add('hidden');
      this.startScreen.classList.remove('hidden');
    }
    this.renderInfo();
  }

  private showProgress(text: string, frac: number): void {
    if (this.game.phase !== 'loading' && this.game.phase !== 'setup') {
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
    const round = this.game.getRoundInfo();
    const baseName = origin.name;
    this.infoBox.innerHTML = `
      <div class="info-line"><span class="k">База</span><span class="v pin-v">${baseName}<button id="to-base" class="pin-btn" title="К старту"><svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><circle cx="8" cy="8" r="5.4" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M8 0.6v3.2M8 12.2v3.2M0.6 8h3.2M12.2 8h3.2" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg></button></span></div>
      <div class="info-line"><span class="k">Получатель</span><span class="v accent pin-v">${target.name}<button id="look-target" class="pin-btn" title="Смотреть на цель"><svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path d="M1 8c2.4-3.2 4.8-4.8 7-4.8S12.6 4.8 15 8c-2.4 3.2-4.8 4.8-7 4.8S3.4 11.2 1 8z" fill="none" stroke="currentColor" stroke-width="1.1"/><circle cx="8" cy="8" r="2" fill="currentColor"/></svg></button><button id="to-target" class="pin-btn" title="К цели"><svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><circle cx="8" cy="8" r="5.4" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M8 0.6v3.2M8 12.2v3.2M0.6 8h3.2M12.2 8h3.2" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/><circle cx="8" cy="8" r="1.4" fill="currentColor"/></svg></button></span></div>
      <div class="info-line"><span class="k">По глобусу</span><span class="v">${formatKm(info.distanceKm)}</span></div>
      <div class="info-line"><span class="k">Направление ствола</span><span class="v">${this.game.getParams().azDeg.toFixed(1)}°</span></div>
      ${round.mode === 'golf'
        ? `<div class="info-line"><span class="k">Удар</span><span class="v">${Math.min(round.index + 1, round.total)}/${round.total}</span></div>
           <div class="info-line"><span class="k">Баллы</span><span class="v">${round.score}</span></div>`
        : `<div class="info-line"><span class="k">Баллы</span><span class="v">${round.score} · ${round.index + 1}/${round.total}</span></div>`}
    `;
  }

  /** Модалка после посадки: результат, разбор траектории и кнопка «дальше» */
  private showLanding(info: LandingInfo): void {
    const title = document.getElementById('land-title') as HTMLElement;
    const city = document.getElementById('land-city') as HTMLElement;
    const stats = document.getElementById('land-stats') as HTMLElement;
    const advice = document.getElementById('land-advice') as HTMLElement;
    const next = document.getElementById('land-next') as HTMLButtonElement;

    const golf = info.mode === 'golf';
    const hit = golf ? info.hit : info.valid && info.missKm < 50;
    const moonHit = info.mode === 'moon' && info.valid && info.missKm <= 500;
    const returnedToEarth = info.outcome === 'impact';
    title.textContent =
      info.mode === 'moon'
        ? moonHit
          ? 'Луна достигнута'
          : returnedToEarth
            ? 'Посылка приземлилась'
            : 'Посылка затеряна в космосе'
        : golf
          ? hit ? 'Лунка закрыта' : info.last ? 'Попытки кончились' : 'Удар с места падения'
          : !info.valid ? 'Не засчитано' : hit ? 'Прямое попадание' : 'Посылка приземлилась';
    const moonLost = info.mode === 'moon' && !moonHit && !returnedToEarth;
    title.className = `land-title${(!info.valid && !golf && info.mode !== 'moon') || moonLost ? ' bad' : hit ? ' good' : ''}`;
    city.textContent = `${info.name} (${info.country})`;

    stats.innerHTML = golf
      ? `
        <div class="land-row"><span>отклонение</span><b>${info.valid && isFinite(info.missKm) ? formatKm(info.missKm) : 'потеряна'}</b></div>
        <div class="land-row"><span>удар</span><b>${info.attempt} / ${info.maxAttempts}</b></div>
        <div class="land-row"><span>множитель</span><b>×${info.multiplier}</b></div>
        <div class="land-row"><span>баллы за удар</span><b class="accent">+${info.score}</b></div>
        <div class="land-row"><span>всего</span><b>${info.total}</b></div>
      `
      : `
        <div class="land-row"><span>отклонение</span><b>${info.valid && isFinite(info.missKm) ? formatKm(info.missKm) : 'потеряна'}</b></div>
        <div class="land-row"><span>баллы</span><b class="accent">+${info.score}</b></div>
        <div class="land-row"><span>всего</span><b>${info.total}</b></div>
      `;

    if (info.score > 0) {
      // есть баллы — вместо разбора траектории хвалим (шкала: 100·e^(−промах/300 км))
      const tiers: [number, string, string][] = [
        [90, 'снайпер планеты', 'Ювелирно: посылка легла почти в самый центр города.'],
        [70, 'отличная точность', 'Посылка накрыла город — до центра считанные десятки километров.'],
        [45, 'хорошая точность', 'Попал в пригород: до центра чуть больше сотни километров.'],
        [20, 'приемлемо', 'Посылка упала в области — до города ещё несколько сотен километров.'],
        [1, 'уже неплохо', 'Дошло хотя бы до нужной страны, но до города далеко.'],
      ];
      const tier = tiers.find(([min]) => info.score >= min) ?? tiers[tiers.length - 1];
      advice.className = 'land-advice praise';
      advice.innerHTML = `<div class="adv-title">${tier[1]}</div>
        <div class="adv-ideal">${tier[2]}</div>`;
    } else {
      const dS = info.mine.speed - info.ideal.speed;
      const dE = info.mine.elevDeg - info.ideal.elevDeg;
      // азимут заворачиваем в −180…180, иначе получается «−192°»
      const dA = (((info.mine.azDeg - info.ideal.azDeg + 540) % 360) + 360) % 360 - 180;
      const sgn = (v: number, d = 2) => `${v > 0 ? '+' : ''}${v.toFixed(d)}`;
      const worst = Math.abs(dS) > Math.abs(dE) && Math.abs(dS) > Math.abs(dA)
        ? 'скорость'
        : Math.abs(dE) > Math.abs(dA) * 3 ? 'угол' : 'направление';
      advice.className = 'land-advice';
      advice.innerHTML = `
        <div class="adv-title">оптимальная траектория</div>
        <div class="adv-ideal">${info.ideal.speed.toFixed(3)} км/с · ${info.ideal.elevDeg.toFixed(2)}° · ${info.ideal.azDeg.toFixed(2)}°</div>
        <div class="adv-delta">разница: скорость ${sgn(dS)} · угол ${sgn(dE, 1)}° · направление ${sgn(dA, 1)}°</div>
        <div class="adv-tip">больше всего расходится <b>${worst}</b> — правь в первую очередь.</div>
        ${worst === 'направление' ? '<div class="adv-hint">Цель видна даже сквозь глобус — покрути глобус мышью, чтобы понять, где она на самом деле.</div>' : ''}
      `;
    }

    next.textContent = info.last
      ? 'Итоги раунда'
      : golf
        ? `Следующий удар ${info.attempt + 1}/${info.maxAttempts}`
        : `Следующая доставка ${info.index + 1}/${info.totalCount}`;
    (document.getElementById('landing') as HTMLElement).classList.remove('hidden');
    this.toast.classList.add('hidden');
  }

  private showBanner(text: string, index: number, total: number): void {
    this.banner.innerHTML = `<span class="b-ico">📦</span><span class="b-text">${text}</span><span class="b-count">${index}/${total}</span>`;
    this.banner.classList.remove('hidden');
    this.banner.classList.remove('pop');
    void this.banner.offsetWidth;
    this.banner.classList.add('pop');
    this.renderInfo();
  }

  private renderFlight(hud: FlightHud): void {
    this.flT.textContent = formatDuration(hud.t) + (hud.paused ? ' (пауза)' : '');
    this.flAlt.textContent = `${hud.altKm.toFixed(1)} км`;
    this.flDist.textContent = formatKm(hud.distTargetKm);
    this.flPath.textContent = `${formatKm(hud.pathKm)} / ${formatKm(MAX_PATH_KM)}`;
    this.flPath.classList.toggle('over', hud.pathKm > MAX_PATH_KM);
    this.flMoon.textContent = formatKm(hud.toMoonKm);
  }

  private showToast(row: DeliveryRow, ideal: ShotResult): void {
    const missText = row.valid && isFinite(row.missKm) ? formatKm(row.missKm) : 'посылка потеряна';
    const idealText =
      isFinite(ideal.missKm) && ideal.flight.points.length > 1
        ? `идеал: ${ideal.params.speed.toFixed(3)} км/с · ${ideal.params.elevDeg.toFixed(2)}° · ${ideal.params.azDeg.toFixed(2)}°`
        : '';
    this.toast.innerHTML = `
      <div class="t-city">${row.city.name}</div>
      <div class="t-line">отклонение: <b>${missText}</b></div>
      <div class="t-score ${row.valid ? '' : 'bad'}">${row.valid ? `+${row.score}` : '0'} баллов</div>
      <div class="t-ideal">${idealText}</div>
    `;
    this.toast.classList.remove('hidden');
    this.toast.classList.add('pop');
  }

  private showRoundEnd(rows: DeliveryRow[], total: number): void {
    const round = this.game.getRoundInfo();
    const golf = round.mode === 'golf';
    const body = rows
      .map((r, i) => {
        const miss = r.valid && isFinite(r.missKm) ? formatKm(r.missKm) : '—';
        return `<tr>
          <td>${i + 1}</td>
          <td>${r.city.name}</td>
          <td>${formatKm(r.distanceKm)}</td>
          <td>${miss}</td>
          <td class="${r.valid ? '' : 'zero'}">${r.score}</td>
        </tr>`;
      })
      .join('');

    const head = golf
      ? '<tr><th>Удар</th><th>Цель</th><th>Отклонение</th><th>Множитель</th><th>Баллы</th></tr>'
      : '<tr><th>#</th><th>Получатель</th><th>По глобусу</th><th>Отклонение</th><th>Баллы</th></tr>';
    const golfBody = golf
      ? rows
          .map((r, i) => {
            const miss = r.valid && isFinite(r.missKm) ? formatKm(r.missKm) : '—';
            return `<tr>
              <td>${i + 1}</td>
              <td>${r.city.name}</td>
              <td>${miss}</td>
              <td>×${golfMultiplier(i + 1)}</td>
              <td class="accent">${r.score}</td>
            </tr>`;
          })
          .join('')
      : body;

    this.resultScreen.innerHTML = `
      <div class="result-card wide">
        <h2>${golf ? 'Гольф окончен' : 'Раунд завершён'}</h2>
        <table class="cmp round">
          <thead>${head}</thead>
          <tbody>${golfBody}</tbody>
          <tfoot><tr><td colspan="${golf ? 4 : 4}">Итого</td><td>${total}</td></tr></tfoot>
        </table>
        <div class="result-actions">
          <button class="ghost" id="again">Ещё раунд</button>
          <button class="primary" id="newbase">Новая база</button>
        </div>
      </div>
    `;
    this.resultScreen.classList.remove('hidden');

    document.getElementById('again')!.addEventListener('click', () => {
      this.resultScreen.classList.add('hidden');
      const base = this.game.getOrigin();
      if (base) void this.game.startRound(base, this.gameMode).then(() => this.syncInputs(this.game.getParams()));
    });
    document.getElementById('newbase')!.addEventListener('click', () => {
      this.resultScreen.classList.add('hidden');
      this.startScreen.classList.remove('hidden');
      this.infoBox.classList.add('hidden');
      this.controlsBox.classList.add('hidden');
    });
  }
}
