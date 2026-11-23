const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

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

const result = spawnSync(process.execPath, process.argv.slice(2), {
  stdio: 'inherit',
  env,
});

process.exit(result.status ?? 0);
