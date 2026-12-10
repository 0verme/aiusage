import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { unstable_dev } from 'wrangler';
import { copyDashboardAssets } from './prepare-dashboard-assets.mjs';

const workerDir = new URL('../', import.meta.url);
const dashboardDistDir = fileURLToPath(new URL('../../dashboard/dist', import.meta.url));
const workerPublicDir = fileURLToPath(new URL('../public', import.meta.url));
const navigation = { 'Sec-Fetch-Mode': 'navigate', Accept: 'text/html' };

test('deployed Dashboard assets and API routes are served independently', { timeout: 120_000 }, async (t) => {
  try {
    await access(new URL('../../dashboard/dist/index.html', import.meta.url));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    execSync('pnpm --filter @aiusage/dashboard build', { cwd: workerDir, stdio: 'inherit' });
  }
  await copyDashboardAssets({ dashboardDistDir, workerPublicDir });
  const worker = await unstable_dev(fileURLToPath(new URL('../src/index.ts', import.meta.url)), {
    config: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)),
    ip: '127.0.0.1',
    port: 0,
    persist: false,
    vars: { MEMORY_PUBLIC: 'false' },
  });
  t.after(() => worker.stop());

  const index = await readFile(`${workerPublicDir}/index.html`, 'utf8');
  async function expectResponse(path, status, type, init) {
    const response = await worker.fetch(path, { redirect: 'manual', ...init });
    assert.equal(response.status, status, `${path} status`);
    assert.match(response.headers.get('Content-Type') ?? '', type, `${path} content type`);
    return response;
  }

  await t.test('known SPA pages serve the same app shell with or without a trailing slash', async () => {
    for (const path of ['/', '/pricing?currency=CNY', '/pricing/', '/embed/docs', '/embed/docs/', '/embed?widget=stats-row1', '/memory/']) {
      for (const headers of [{}, navigation]) {
        const response = await expectResponse(path, 200, /^text\/html\b/, { headers });
        assert.equal(await response.text(), index, path);
      }
    }
    const head = await expectResponse('/embed/docs', 200, /^text\/html\b/, { method: 'HEAD' });
    assert.equal(await head.text(), '');
  });

  await t.test('favicon and fingerprinted assets match the build; missing assets do not get the shell', async () => {
    const script = index.match(/src="(\/assets\/[^"\s]+\.js)"/)?.[1];
    const css = index.match(/href="(\/assets\/[^"\s]+\.css)"/)?.[1];
    assert.ok(script && css, 'index references a built script and stylesheet');
    for (const [path, type] of [['/favicon.ico', /^image\//], [script, /javascript/], [css, /^text\/css\b/]]) {
      const response = await expectResponse(path, 200, type);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(`${workerPublicDir}${path}`), path);
    }
    for (const path of ['/assets/missing.js', '/missing.ico', '/embed/not-a-page']) {
      for (const headers of [{}, navigation]) {
        const response = await expectResponse(path, 404, /^(?!text\/html\b)/, { headers });
        assert.doesNotMatch(await response.text(), /<!doctype html|id="root"/i, path);
      }
    }
  });

  await t.test('API keeps JSON, namespace 404s, and authorization even on browser navigation', async () => {
    const json = /^application\/json\b/;
    const pricing = await expectResponse('/api/v1/public/pricing', 200, json, { headers: navigation });
    assert.ok(Object.keys((await pricing.json()).providers).length > 0);
    const health = await expectResponse('/api/v1/health', 200, json, { headers: navigation });
    assert.equal((await health.json()).ok, true);
    for (const path of ['/api', '/api/', '/api/v1/not-a-route']) {
      const response = await expectResponse(path, 404, json, { headers: navigation });
      assert.equal((await response.json()).error.code, 'NOT_FOUND');
    }
    const hiddenMemory = await expectResponse('/api/v1/public/memory', 404, json, { headers: navigation });
    assert.equal((await hiddenMemory.json()).error.code, 'MEMORY_NOT_ENABLED');
    const protectedWrite = await expectResponse('/api/v1/memory/ingest', 401, json, { method: 'POST' });
    assert.equal((await protectedWrite.json()).error.code, 'INVALID_TOKEN');
  });
});
