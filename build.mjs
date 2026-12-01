// Builds the program's window (dist/) from src/. The Windows installer is made by `npm run dist`.
import { build } from 'esbuild';
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
const out = await build({ entryPoints: ['src/app.js'], bundle: true, format: 'iife', minify: true, write: false, target: ['chrome130'], legalComments: 'none', logLevel: 'warning' });
const js = out.outputFiles[0].text;
mkdirSync('dist', { recursive: true });
writeFileSync('dist/app.js', js);
const html = readFileSync('src/index.html', 'utf8')
  .replace('/*LEAFLET_CSS*/', () => readFileSync('node_modules/leaflet/dist/leaflet.css', 'utf8'))
  .replace('/*APP_CSS*/', () => readFileSync('src/styles.css', 'utf8'))
  .replace('<script>/*APP_JS*/</script>', '<script src="app.js"></script>');
writeFileSync('dist/index.html', html);
console.log('built', (js.length / 1024).toFixed(0) + ' KB');
