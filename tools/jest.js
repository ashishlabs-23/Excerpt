const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const candidates = [
  'C:/Excerpt_Cache/node_modules/jest/bin/jest.js',
  path.resolve(__dirname, '../node_modules/jest/bin/jest.js'),
];
const jestBin = candidates.find(c => fs.existsSync(c)) || 'jest';

const env = {
  ...process.env,
  NODE_PATH: [
    'C:/Excerpt_Cache/node_modules',
    'C:/Excerpt_Cache/apps/web/node_modules',
    'C:/Excerpt_Cache/apps/api/node_modules',
    process.env.NODE_PATH,
  ].filter(Boolean).join(path.delimiter),
};

const result = spawnSync(process.execPath, [jestBin, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env,
});
process.exit(result.status ?? 0);
