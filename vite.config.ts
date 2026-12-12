import { defineConfig } from 'vite';

export default defineConfig({
  // относительные пути: одинаково работает и в Docker, и на GitHub Pages (/repo/)
  base: './',
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    // Docker Desktop на Windows не доставляет fs-события из bind-mount — опрашиваем файлы
    watch: { usePolling: true, interval: 300 },
    // HMR-сокет публикуется на хостовый порт
    hmr: { clientPort: 5180 },
  },
  build: { target: 'es2022' },
});
