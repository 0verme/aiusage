import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { verifyApproval, verifyTarget } from './gate.mjs';
import { migrate, pendingMigrations, verifyDeployment, versionOnTraffic } from './production.mjs';
import { checkRegistry, packedDependencies } from './npm.mjs';
import { smoke } from './smoke.mjs';

const sha = 'a'.repeat(40);
const repo = '0verme/aiusage';
const current = '11111111-1111-1111-1111-111111111111';
const uploaded = '22222222-2222-2222-2222-222222222222';
const evidence = `https://github.com/${repo}/issues/31#issuecomment-123`;
const migrations = ['0001_init.sql', '0002_add.sql'];
const dispatch = { sha, dispatchSha: sha, event: 'workflow_dispatch', ref: 'refs/heads/main', attempt: '1', repo };
const ciRun = { path: '.github/workflows/ci.yml', event: 'push', head_branch: 'main', head_repository: { full_name: repo },
  head_sha: sha, status: 'completed', conclusion: 'success', html_url: 'ci-url' };

function api({ live = sha, ci = ciRun, rules = ['deletion', 'non_fast_forward'] } = {}) {
  return async path => {
    if (path === `/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${sha}&per_page=1`) return { workflow_runs: [ci] };
    if (path === '/git/ref/heads/main') return { object: { sha: live } };
    if (path === '/rules/branches/main') return rules.map(type => ({ type }));
    throw new Error(`Unexpected query: ${path}`);
  };
}

test('main dispatch requires the full exact green main-push SHA (not a PR or a rerun)', async () => {
  assert.equal(await verifyTarget({ ...dispatch, api: api(), checkRules: true }), 'ci-url');
  for (const overrides of [{ event: 'push' }, { event: 'pull_request' }, { ref: 'refs/heads/feature' },
    { sha: 'abc123' }, { sha: 'b'.repeat(40) }, { attempt: '2' }]) {
    await assert.rejects(verifyTarget({ ...dispatch, ...overrides, api: api() }), /dispatch|full SHA/i);
  }
  for (const ci of [null, { ...ciRun, event: 'pull_request' }, { ...ciRun, status: 'in_progress' },
    { ...ciRun, conclusion: 'failure' }, { ...ciRun, head_repository: { full_name: 'fork/aiusage' } }]) {
    await assert.rejects(verifyTarget({ ...dispatch, api: api({ ci }) }), /not green/);
  }
});

test('queued SHA goes stale; production refuses main without anti-rewind rules', async () => {
  await assert.rejects(verifyTarget({ ...dispatch, api: api({ live: 'b'.repeat(40) }) }), /Stale target/);
  await assert.rejects(verifyTarget({ ...dispatch, api: api({ rules: ['deletion'] }), checkRules: true }), /force pushes/);
});

test('environment name alone cannot pass the production reviewer check', async () => {
  const check = { runId: '42', actor: 'author' };
  const review = { state: 'approved', user: { login: 'reviewer' }, environments: [{ name: 'production' }] };
  await verifyApproval({ ...check, api: async path => {
    assert.equal(path, '/actions/runs/42/approvals');
    return [review];
  } });
  for (const history of [[], [{ ...review, user: { login: 'Author' } }], [{ ...review, state: 'rejected' }],
    [{ ...review, environments: [{ name: 'preview' }] }]]) {
    await assert.rejects(verifyApproval({ ...check, api: async () => history }), /Missing independent/);
  }
  await verifyApproval({ ...check, mode: 'manual-custodian' });
});

test('production must have one active version and a migration ledger that matches the target in order', () => {
  assert.equal(versionOnTraffic({ versions: [{ percentage: 100, version_id: current }] }), current);
  assert.throws(() => versionOnTraffic({ versions: [{ percentage: 90, version_id: current }, { percentage: 10, version_id: uploaded }] }), /100%/);
  assert.deepEqual(pendingMigrations(migrations, migrations.slice(0, 1)), [migrations[1]]);
  assert.deepEqual(pendingMigrations(migrations, migrations), []);
  assert.throws(() => pendingMigrations(migrations, [migrations[1]]), /not a prefix/);
  assert.throws(() => pendingMigrations(migrations, [...migrations, '0003_future.sql']), /not a prefix/);
});

function mockRollout({ stale, migrationFail, deployFail, smokeFail, workerDrift, planDrift, bookmarkFail, none, unfinished } = {}) {
  const trace = [];
  let pending = none ? [] : [migrations[1]];
  let version = workerDrift ? uploaded : current;
  const ops = {
    version: () => { trace.push('version'); return version; },
    pending: () => { trace.push('ledger'); return pending; },
    timeTravel: () => { trace.push('backup'); if (bookmarkFail) throw new Error('bookmark failed'); return '2026-01-01'; },
    gate: () => { trace.push('last gate'); if (stale) throw new Error('stale'); },
    apply: () => { trace.push('migrate'); if (migrationFail) throw new Error('migration failed'); if (!unfinished) pending = []; },
  };
  async function run() {
    await migrate({ current, pending: none || planDrift ? 'none' : migrations[1], evidence, reviewed: 'true', repo }, ops);
    trace.push('deploy');
    if (deployFail) throw new Error('deploy failed');
    version = uploaded;
    await verifyDeployment({ current, uploaded }, ops);
    trace.push('smoke');
    if (smokeFail) throw new Error('smoke failed');
  }
  return { run, trace, ops };
}

test('write order is preflight → migration → deploy → checks; empty plans do not apply migrations', async () => {
  const { run, trace } = mockRollout();
  await run();
  assert.deepEqual(trace, ['version', 'ledger', 'backup', 'last gate', 'migrate', 'ledger', 'deploy', 'version', 'ledger', 'smoke']);
  const noMigrations = mockRollout({ none: true });
  await noMigrations.run();
  assert.ok(!noMigrations.trace.includes('migrate'));
});

test('drift, missing bookmark and stale main stop before production writes', async () => {
  for (const [options, match] of [[{ workerDrift: true }, /version drift/], [{ planDrift: true }, /migrations drift/],
    [{ bookmarkFail: true }, /bookmark failed/], [{ stale: true }, /stale/]]) {
    const { run, trace } = mockRollout(options);
    await assert.rejects(run(), match);
    assert.ok(!trace.includes('migrate') && !trace.includes('deploy'));
  }
});

test('migration failure stops deploy; deploy failure stops smoke; smoke failure does not roll back', async () => {
  for (const [options, match, traceEnd] of [[{ migrationFail: true }, /migration failed/, 'migrate'],
    [{ unfinished: true }, /Pending migrations remain/, 'ledger'], [{ deployFail: true }, /deploy failed/, 'deploy'],
    [{ smokeFail: true }, /smoke failed/, 'smoke']]) {
    const { run, trace } = mockRollout(options);
    await assert.rejects(run(), match);
    assert.equal(trace.at(-1), traceEnd);
    assert.ok(!trace.includes('rollback'));
  }
  await assert.rejects(verifyDeployment({ current, uploaded }, { version: () => current }), /does not match/);
});

test('npm publication rejects existing versions, non-404 registry errors and local dependencies', async () => {
  const release = { name: '@aiusage/pricing', version: '1.0.0' };
  const response = status => async () => ({ status, json: async () => ({ versions: { '1.0.0': {} } }) });
  await assert.rejects(checkRegistry(release, response(200)), /already exists/);
  await checkRegistry({ ...release, version: '1.1.0' }, response(200));
  await assert.rejects(checkRegistry(release, response(503)), /not publishing/);
  await assert.rejects(checkRegistry(release, response(404)), /explicitly allow/);
  await checkRegistry({ ...release, first: 'true' }, response(404));
  assert.throws(() => packedDependencies({ dependencies: { a: 'workspace:*' } }), /local-only/);
  assert.deepEqual(packedDependencies({ dependencies: { a: '1.0.0' } }), ['a@1.0.0']);
});

function browser({ brokenPage, status = 200, text = 'rendered content', redirected = false } = {}) {
  return { newPage: async () => {
    let activeUrl;
    const locator = {
      first: () => locator,
      waitFor: async () => {},
      innerText: async () => activeUrl === `https://fixture.invalid${brokenPage}` ? text : 'rendered content',
    };
    return {
      goto: async url => {
        activeUrl = url;
        const broken = url === `https://fixture.invalid${brokenPage}`;
        return { status: () => broken ? status : 200, url: () => url, headers: () => ({ 'content-type': 'text/html' }),
          request: () => ({ redirectedFrom: () => broken && redirected }) };
      },
      locator: () => locator,
      getByRole: () => locator,
      close: async () => {},
    };
  } };
}

function apiResponse(brokenApi) {
  return async url => {
    const health = url.endsWith('/health');
    const data = health ? { service: 'aiusage', schemaVersion: 1, time: '2026-01-01' } :
      { filters: { selection: { range: 'latest' } }, totalCostUsd: 0, totalEvents: 0, tokenComposition: [] };
    return new Response(JSON.stringify(url.includes(brokenApi ?? 'no-match') ? {} : data),
      { headers: { 'content-type': 'application/json' } });
  };
}

test('public smoke checks response contracts, exact URLs and rendered content rather than HTTP 200 alone', async () => {
  const origin = 'https://fixture.invalid';
  await smoke({ origin, context: browser(), request: apiResponse() });
  await assert.rejects(smoke({ origin, context: browser({ brokenPage: '/pricing', status: 500 }), request: apiResponse() }), /\/pricing: expected HTML 200/);
  await assert.rejects(smoke({ origin, context: browser({ brokenPage: '/embed/docs', redirected: true }), request: apiResponse() }), /\/embed\/docs: expected HTML 200/);
  await assert.rejects(smoke({ origin, context: browser({ brokenPage: '/', text: ' ' }), request: apiResponse() }), /rendered content is empty/);
  await assert.rejects(smoke({ origin, context: browser(), request: apiResponse('/overview') }), /unexpected response contract/);
  await assert.rejects(smoke({ origin, context: browser(), request: apiResponse('/health') }), /unexpected response contract/);
});

const workflows = new URL('../../.github/workflows/', import.meta.url);
const workflow = name => readFileSync(new URL(`${name}.yml`, workflows), 'utf8');
const triggers = content => content.split('\n').slice(content.split('\n').indexOf('"on":') + 1)
  .filter((line, index, lines) => index < lines.indexOf('')).flatMap(line => /^  ([a-z_]+):$/.exec(line)?.slice(1) ?? []);

test('event wiring: only the build job on PR/push; manual release jobs own their writes', () => {
  const ci = workflow('ci');
  const production = workflow('production');
  const npm = workflow('npm-release');
  assert.deepEqual(triggers(ci), ['push', 'pull_request']);
  assert.deepEqual([...ci.split('\njobs:\n')[1].matchAll(/^  ([a-z_]+):$/gm)].map(match => match[1]), ['build']);
  assert.doesNotMatch(ci, /secrets\.|wrangler|publish|deployment/);
  assert.deepEqual(triggers(production), ['workflow_dispatch']);
  assert.deepEqual(triggers(npm), ['workflow_dispatch']);
  const rollout = production.split('\n  rollout:\n')[1];
  assert.match(rollout, /environment: production\s+concurrency:\s+group: aiusage-production\s+cancel-in-progress: false/);
  assert.match(rollout, /gate\.mjs production[\s\S]+production\.mjs migrate[\s\S]+cloudflare-worker-deploy@[\s\S]+production\.mjs verify[\s\S]+smoke\.mjs/);
  assert.match(npm, /environment: npm-production[\s\S]+npm\.mjs pack[\s\S]+npm\.mjs publish/);
  assert.doesNotMatch(production, /command: rollback|continue-on-error|if: always/);
});
