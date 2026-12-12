import './style.css';
import { Game } from './game';
import { Ui } from './ui';

const container = document.getElementById('scene') as HTMLDivElement;
const game = new Game(container);
const ui = new Ui(game);

// отладочный доступ из консоли браузера
(window as unknown as { __game: Game; __ui: Ui }).__game = game;
(window as unknown as { __game: Game; __ui: Ui }).__ui = ui;

game.loadWorld();
