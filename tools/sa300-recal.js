// SA300 red calibration: swap the dark-red / orange family for the bright, pure red this panel can
// actually render. The explanatory comment block inside :root deliberately NAMES the old values, so
// those lines are excluded - a blind replace would rewrite the documentation of the fix.
const fs = require('fs');
const path = require('path');
const FILE = path.join(__dirname, '..', 'live-home.html');
const lines = fs.readFileSync(FILE, 'utf8').split('\n');

const SWAPS = [
  [/rgba\(161,\s*0,\s*0,/g, 'rgba(255,43,43,'],       // the --blood/#a10000 tints
  [/rgba\(168,\s*10,\s*10,/g, 'rgba(255,43,43,'],      // .pill.no / button.danger tints
  [/rgba\(255,\s*180,\s*84,/g, 'rgba(255,74,61,'],     // the amber tints -> red-warning
  [/rgba\(255,\s*102,\s*0,/g, 'rgba(255,43,43,'],      // the live-mode orange glow -> red glow
  [/#FF6600/g, '#ff2b2b'],                             // orange border/text -> real red
  [/#ff6600/g, '#ff2b2b'],
  [/#ffd9a0/g, '#ffb3b3'],                             // pale tan text -> light red
  [/#a30808/g, '#ff2b2b'],                             // the JS loss/live red
];
const counts = SWAPS.map(() => 0);
let touched = 0;
const EXCLUDE = (n) => n >= 19 && n <= 51;             // the calibration comment block (1-based)
for (let i = 0; i < lines.length; i++) {
  if (EXCLUDE(i + 1)) continue;
  const before = lines[i];
  let after = before;
  SWAPS.forEach(([re, to], k) => {
    const m = after.match(re);
    if (m) { counts[k] += m.length; after = after.replace(re, to); }
  });
  if (after !== before) { lines[i] = after; touched++; }
}
fs.writeFileSync(FILE, lines.join('\n'));
console.log('SA300 red calibration applied to ' + path.basename(FILE));
console.log('  lines changed: ' + touched);
const labels = ['--blood/#a10000 tints', 'pill/danger tints', 'amber tints', 'orange glow', '#FF6600', '#ff6600', '#ffd9a0 tan', '#a30808 JS red'];
labels.forEach((l, k) => console.log('  ' + l.padEnd(22) + ' x' + counts[k]));
// prove nothing of the old family survived outside the comment
const body = lines.filter((_, i) => !EXCLUDE(i + 1)).join('\n');
const left = body.match(/#a10000|#8a0303|#a30808|#ff6600|#ffd9a0|rgba\(161,0,0|rgba\(168,10,10|rgba\(255,180,84|rgba\(255,102,0/gi) || [];
console.log(left.length ? ('STILL PRESENT: ' + [...new Set(left)].join(', ')) : 'no dark-red or orange value remains outside the comment');
