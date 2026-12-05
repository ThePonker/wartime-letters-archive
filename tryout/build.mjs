// Builds the try-out page: the real program's screens + a pretend computer (shim.js) in one HTML file.
// Run from the program's folder: node /root/tryout/build.mjs <out.html>
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';

const here = path.dirname(new URL(import.meta.url).pathname);
const out = process.argv[2] || path.join(here, 'index.html');

const tryPlugin = {
  name: 'try-out',
  setup(b) {
    b.onLoad({ filter: /src[\\/]ai\.js$/ }, () => ({ contents: readFileSync(path.join(here, 'ai-fake.js'), 'utf8'), loader: 'js' }));
    b.onLoad({ filter: /src[\\/]app\.js$/ }, args => {
      let s = readFileSync(args.path, 'utf8');
      const start = s.indexOf("function imageUrl(page, kind = 'image') {");
      const end = s.indexOf('\n}\n', start) + 3;
      if (start < 0 || end < 3) throw new Error('imageUrl not found');
      s = s.slice(0, start) + "function imageUrl(page, kind = 'image') { return window.__TRY.imageUrl(page, kind); }\n" + s.slice(end);
      const photo = "archive://local/${p.photoFile.split('/').map(encodeURIComponent).join('/')}";
      if (!s.includes(photo)) throw new Error('photo url not found');
      s = s.replace(photo, '${window.__TRY.fileUrl(p.photoFile)}');
      return { contents: s, loader: 'js', resolveDir: path.dirname(args.path) };
    });
  },
};

const res = await build({ entryPoints: ['src/app.js'], bundle: true, format: 'iife', minify: true, write: false, target: ['chrome120', 'firefox120', 'safari16'], legalComments: 'none', logLevel: 'warning', plugins: [tryPlugin] });
const js = res.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const shim = readFileSync(path.join(here, 'shim.js'), 'utf8').replace(/<\/script/gi, '<\\/script');

const tryCss = `
#try-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;padding:8px 16px;background:#1f3b57;color:#eef4fa;font:14px/1.4 system-ui,'Segoe UI',sans-serif}
#try-bar strong{background:#f2c14e;color:#1f2a33;border-radius:999px;padding:1px 10px;font-size:12px;letter-spacing:.04em}
#try-bar span{flex:1 1 320px}
#try-bar button{font:inherit;font-size:13px;border:1px solid #9cb7d1;background:transparent;color:#eef4fa;border-radius:7px;padding:5px 11px;cursor:pointer;min-height:32px}
#try-bar button:hover,#try-bar button:focus-visible{background:#2d5378;outline:2px solid #f2c14e;outline-offset:1px}
#try-note{position:fixed;left:50%;bottom:22px;transform:translateX(-50%);max-width:min(560px,92vw);background:#1f3b57;color:#fff;border-radius:10px;padding:11px 16px;font:14px/1.45 system-ui,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.3);z-index:99999}
`;

const html = readFileSync('src/index.html', 'utf8')
  .replace('<title>Wartime Letters Archive</title>', '<title>Wartime Letters Archive – try-out</title>\n<link rel="preconnect" href="https://fonts.googleapis.com">\n<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Homemade+Apple&display=swap">')
  .replace('/*LEAFLET_CSS*/', () => readFileSync('node_modules/leaflet/dist/leaflet.css', 'utf8'))
  .replace('/*APP_CSS*/', () => readFileSync('src/styles.css', 'utf8') + tryCss)
  .replace('<script>/*APP_JS*/</script>', () => `<script>${shim}</script>\n<script>${js}</script>`)
  .replace('<!doctype html>', '<!DOCTYPE html>');
writeFileSync(out, html);
console.log('try-out built', (html.length / 1024).toFixed(0) + ' KB ->', out);
