import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gate, requireThat, summary } from './gate.mjs';

const registry = 'https://registry.npmjs.org';
const packages = { cli: '@0verme/aiusage-cli', pricing: '@aiusage/pricing' };

export async function checkRegistry({ name, version, first }, request = fetch) {
  const response = await request(`${registry}/${encodeURIComponent(name)}`, {
    headers: { Accept: 'application/vnd.npm.install-v1+json' },
    redirect: 'error', signal: AbortSignal.timeout(20_000),
  });
  if (response.status === 404) {
    requireThat(first === 'true', `${name} is not public on npm; verify scope ownership and explicitly allow first publish.`);
    return;
  }
  requireThat(response.status === 200, `npm registry lookup failed (HTTP ${response.status}); not publishing.`);
  const { versions } = await response.json();
  requireThat(versions && typeof versions === 'object' && !Array.isArray(versions), 'Invalid npm registry metadata.');
  requireThat(!Object.hasOwn(versions, version), `${name}@${version} already exists; npm versions are immutable.`);
}

function fileIn(dir) {
  const files = readdirSync(dir);
  requireThat(files.length === 1 && files[0].endsWith('.tgz'), 'Expected exactly one packed tarball.');
  return join(dir, files[0]);
}

function checkManifest({ name, version }, manifest) {
  requireThat(manifest.name === name && manifest.version === version && !manifest.private,
    `Expected the existing Fork package name and version ${name}@${version}.`);
}

export function packedDependencies(manifest) {
  return Object.entries({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies })
    .map(([name, spec]) => {
      requireThat(typeof spec === 'string' && !/^(workspace|file|link):/.test(spec),
        `${name} has a local-only dependency reference in the release tarball.`);
      return `${name}@${spec}`;
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { PACKAGE: pkg, RELEASE_VERSION: version, FIRST_PUBLISH: first, RUNNER_TEMP: tmp } = process.env;
  requireThat(Object.hasOwn(packages, pkg) && /^\d+\.\d+\.\d+$/.test(version ?? ''), 'Select a package and an exact stable version.');
  const dir = join(tmp, 'npm-release-package');
  const release = { name: packages[pkg], version, first };
  checkManifest(release, JSON.parse(readFileSync(`packages/${pkg}/package.json`, 'utf8')));

  if (process.argv[2] === 'pack') {
    await checkRegistry(release);
    mkdirSync(dir);
    execFileSync('pnpm', ['--dir', `packages/${pkg}`, 'pack', '--pack-destination', dir], { stdio: 'inherit' });
    const manifest = JSON.parse(execFileSync('tar', ['-xOf', fileIn(dir), 'package/package.json'], { encoding: 'utf8' }));
    checkManifest(release, manifest);
    for (const dependency of packedDependencies(manifest)) {
      try {
        const result = JSON.parse(execFileSync('npm', ['view', dependency, 'version', '--json', `--registry=${registry}`],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
        requireThat(typeof result === 'string' || (Array.isArray(result) && result.length), 'No matching version.');
      } catch {
        throw new Error(`Cannot verify public runtime dependency ${dependency}; not publishing.`);
      }
    }
    summary(`Pack verified for ${release.name}@${version}.`);
  } else if (process.argv[2] === 'publish') {
    requireThat(process.env.NODE_AUTH_TOKEN, 'npm-production credential is not configured.');
    try {
      execFileSync('npm', ['whoami', `--registry=${registry}`], { stdio: 'pipe' });
    } catch {
      throw new Error('Cannot authenticate to npm; check the environment credential without logging it.');
    }
    await checkRegistry(release);
    await gate({ checkout: true });
    execFileSync('npm', ['publish', fileIn(dir), '--access', 'public', '--ignore-scripts', `--registry=${registry}`], { stdio: 'inherit' });
  } else {
    throw new Error('Unsupported npm release phase.');
  }
}
