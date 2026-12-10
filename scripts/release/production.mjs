import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { gate, requireThat, summary } from './gate.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const migration = /^\d{4}_[a-z0-9_]+\.sql$/;
const db = 'aiusage-db';
const worker = 'aiusage';

export function versionOnTraffic(deployment) {
  const [version] = deployment.versions ?? [];
  requireThat(deployment.versions?.length === 1 && version?.percentage === 100 && uuid.test(version.version_id),
    'Expected exactly one Worker version on 100% of production traffic.');
  return version.version_id;
}

export function pendingMigrations(files, ledger) {
  requireThat(files.length > 0 && files.every(name => migration.test(name)) &&
    new Set(files.map(name => name.slice(0, 4))).size === files.length, 'Unexpected migration filenames.');
  requireThat(ledger.length <= files.length && ledger.every((name, index) => name === files[index]),
    'Production migration ledger is not a prefix of target migrations; stop for manual investigation.');
  return files.slice(ledger.length);
}

export async function migrate({ current, pending, evidence, reviewed, repo }, ops) {
  requireThat(uuid.test(current) && (pending === 'none' || pending?.split(',').every(name => migration.test(name))),
    'Provide the current Worker version UUID and ordered pending filenames (or none).');
  const prefix = `https://github.com/${repo}/issues/`;
  requireThat(reviewed === 'true' && evidence?.startsWith(prefix) && /^\d+#issuecomment-\d+$/.test(evidence.slice(prefix.length)),
    'Record compatibility, backup and recovery review in a repository issue comment and attest to it.');
  const actual = await ops.version();
  requireThat(actual === current, `Production version drift: expected ${current}, got ${actual}.`);
  const names = await ops.pending();
  const plan = names.join(',') || 'none';
  requireThat(plan === pending, `Pending migrations drift: actual ${plan}.`);
  const time = await ops.timeTravel();
  summary(`Production before: \`${actual}\` · pending: \`${plan}\` · Time Travel verified for ${time} · review: ${evidence}`);
  // Last gate before the first write. Do not abandon a compatible rollout once migration starts.
  await ops.gate();
  if (names.length) await ops.apply();
  requireThat((await ops.pending()).length === 0, 'Pending migrations remain after migration; not deploying.');
}

export async function verifyDeployment({ current, uploaded }, ops) {
  const actual = await ops.version();
  summary(`Worker after deploy: expected \`${uploaded}\`, active \`${actual}\``);
  requireThat(uuid.test(uploaded) && uploaded !== current && actual === uploaded,
    'Production traffic does not match the new Wrangler deployment.');
  requireThat((await ops.pending()).length === 0, 'Pending migrations remain after deployment.');
  summary('D1 migration ledger matches the target (nothing pending).');
}

function wrangler(...args) {
  const apply = args[1] === 'migrations';
  return execFileSync('pnpm', ['exec', 'wrangler', ...args], {
    cwd: new URL('../../packages/worker/', import.meta.url),
    env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' },
    encoding: 'utf8', stdio: apply ? 'inherit' : ['ignore', 'pipe', 'inherit'],
  });
}

const production = {
  version: () => versionOnTraffic(JSON.parse(wrangler('deployments', 'status', '--name', worker, '--json'))),
  pending() {
    // SELECT only; Wrangler's migrations list has no JSON mode and can initialize the ledger.
    const [result] = JSON.parse(wrangler('d1', 'execute', db, '--remote', '--json', '--command',
      'SELECT name FROM d1_migrations ORDER BY id'));
    requireThat(result?.success === true && Array.isArray(result.results), 'Unable to read the D1 migration ledger.');
    const files = readdirSync(new URL('../../packages/worker/migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort();
    return pendingMigrations(files, result.results.map(row => row.name));
  },
  timeTravel() {
    const timestamp = new Date().toISOString();
    const { bookmark } = JSON.parse(wrangler('d1', 'time-travel', 'info', db, '--timestamp', timestamp, '--json'));
    requireThat(typeof bookmark === 'string' && bookmark.length > 0, 'Cannot obtain a D1 Time Travel bookmark.');
    return timestamp;
  },
  gate: () => gate({ checkout: true, production: true }),
  apply: () => wrangler('d1', 'migrations', 'apply', db, '--remote'),
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { EXPECTED_WORKER: current, EXPECTED_PENDING: pending, RELEASE_EVIDENCE: evidence,
    REVIEWED: reviewed, GITHUB_REPOSITORY: repo, WRANGLER_OUTPUT_FILE_PATH: output } = process.env;
  requireThat(process.env.CLOUDFLARE_API_TOKEN && process.env.CLOUDFLARE_ACCOUNT_ID,
    'Production environment credentials have not been provisioned.');
  if (process.argv[2] === 'migrate') {
    await migrate({ current, pending, evidence, reviewed, repo }, production);
  } else if (process.argv[2] === 'verify') {
    const deploys = readFileSync(output, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(line => line.type === 'deploy' && line.worker_name === worker);
    requireThat(deploys.length === 1, 'Missing or ambiguous Wrangler deployment output.');
    await verifyDeployment({ current, uploaded: deploys[0].version_id }, production);
  } else {
    throw new Error('Unsupported production phase.');
  }
}
