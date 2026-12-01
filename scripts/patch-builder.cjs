// electron-builder normally runs the Windows installer under Wine (on Linux) to extract the uninstaller.
// Wine doesn't work in the cloud build machine, so this lets EB_NO_WINE=1 use its built-in reader instead.
const fs = require('fs');
const f = require.resolve('app-builder-lib/out/targets/nsis/NsisTarget.js');
let s = fs.readFileSync(f, 'utf8');
if (!s.includes('EB_NO_WINE')) {
  s = s.replace('if ((0, macosVersion_1.isMacOsCatalina)()) {', 'if (process.env.EB_NO_WINE === "1" || (0, macosVersion_1.isMacOsCatalina)()) {');
  fs.writeFileSync(f, s);
  console.log('patched electron-builder for building without Wine');
}
