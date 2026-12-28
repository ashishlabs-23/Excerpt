const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const candidates = [
  'C:/Excerpt_Cache/node_modules/tsx/dist/cli.mjs',
  path.resolve(__dirname, '../apps/api/node_modules/tsx/dist/cli.mjs'),
  path.resolve(__dirname, '../node_modules/tsx/dist/cli.mjs'),
];
const tsxBin = candidates.find(c => fs.existsSync(c));

const cacheNodeModules = 'C:\\Excerpt_Cache\\node_modules';
const apiNodeModules = path.resolve(__dirname, '../apps/api/node_modules');
const rootNodeModules = path.resolve(__dirname, '../node_modules');

const nodePaths = [
  cacheNodeModules,
  apiNodeModules,
  rootNodeModules,
  process.env.NODE_PATH,
].filter(p => p && fs.existsSync(p));

const env = {
  ...process.env,
  NODE_PATH: nodePaths.join(path.delimiter),
};

let result;
if (tsxBin) {
  result = spawnSync(process.execPath, [tsxBin, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env,
  });
} else {
  const isWin = process.platform === 'win32';
  const rawArgs = ['tsx', ...process.argv.slice(2)];
  const safeArgs = isWin ? rawArgs.map(a => (/\s/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)) : rawArgs;
  result = spawnSync(isWin ? 'npx.cmd' : 'npx', safeArgs, {
    stdio: 'inherit',
    env,
    shell: isWin,
  });
}

process.exit(result.status ?? 0);
