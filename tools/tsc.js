const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const candidates = [
  'C:/Excerpt_Cache/node_modules/typescript/bin/tsc',
  path.resolve(__dirname, '../node_modules/typescript/bin/tsc'),
];
const tscBin = candidates.find(c => fs.existsSync(c)) || 'tsc';

const args = process.argv.slice(2);
if (args.length === 0 || (args.length === 1 && args[0] === '--build')) {
  // 1. Build composite packages (clipping-core)
  const buildRes = spawnSync(process.execPath, [tscBin, '--build'], { stdio: 'inherit' });
  if (buildRes.status !== 0) process.exit(buildRes.status ?? 1);

  // 2. Typecheck apps/api
  const apiRes = spawnSync(process.execPath, [tscBin, '--project', 'apps/api/tsconfig.json', '--noEmit'], { stdio: 'inherit' });
  if (apiRes.status !== 0) process.exit(apiRes.status ?? 1);

  // 3. Typecheck apps/web
  const webRes = spawnSync(process.execPath, [tscBin, '--project', 'apps/web/tsconfig.json', '--noEmit'], { stdio: 'inherit' });
  if (webRes.status !== 0) process.exit(webRes.status ?? 1);

  process.exit(0);
}

const result = spawnSync(process.execPath, [tscBin, ...args], {
  stdio: 'inherit',
});
process.exit(result.status ?? 0);
