import { defineConfig } from 'vite';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

const commitId = process.env.GITHUB_SHA?.slice(0, 8) || execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], { encoding: 'utf8' }).trim();
const buildTimestamp = new Date().toISOString();
const buildVersion = `${commitId} · ${buildTimestamp}`;

export default defineConfig({
  base: '/',
  define: {
    __BUILD_VERSION__: JSON.stringify(buildVersion),
  },
  plugins: [{
    name: 'mundaneum-version-service-worker',
    closeBundle() {
      const workerPath = 'dist/sw.js';
      const worker = readFileSync(workerPath, 'utf8');
      const assets = readdirSync('dist/assets').map((name) => `./assets/${name}`);
      writeFileSync(workerPath, worker
        .replaceAll('__BUILD_ID__', `${commitId}-${buildTimestamp.replace(/[-:.TZ]/gu, '')}`)
        .replace("['__PRECACHE_ASSETS__']", JSON.stringify(assets)));
    },
  }],
});
