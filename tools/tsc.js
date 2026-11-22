const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const candidates = [
  'C:/Excerpt_Cache/node_modules/typescript/bin/tsc',
  path.resolve(__dirname, '../node_modules/typescript/bin/tsc'),
];
const tscBin = candidates.find(c => fs.existsSync(c)) || 'tsc';

const cacheNodeModules = 'C:\\Excerpt_Cache\\node_modules';
const env = { ...process.env };
if (fs.existsSync(cacheNodeModules)) {
  env.NODE_PATH = env.NODE_PATH ? `${cacheNodeModules};${env.NODE_PATH}` : cacheNodeModules;
}

const result = spawnSync(process.execPath, [tscBin, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env,
});
process.exit(result.status ?? 0);
