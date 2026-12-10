import { pathToFileURL } from 'node:url';
import { requireThat, summary } from './gate.mjs';

const pages = {
  '/': '.dashboard-content .dashboard-kpi-grid .kpi-cost',
  '/pricing': '#root table tbody tr',
  '/embed/docs': '#root h2 + p',
};

export async function smoke({ origin, context, request = fetch }) {
  const checks = Object.entries(pages).map(async ([path, marker]) => {
    const page = await context.newPage();
    try {
      const url = `${origin}${path}`;
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      requireThat(response?.status() === 200 && response.url() === url && !response.request().redirectedFrom() &&
        /^text\/html\b/i.test(response.headers()['content-type'] ?? ''), `${path}: expected HTML 200 without redirects.`);
      const node = page.locator(marker).first();
      await node.waitFor({ state: 'visible', timeout: 20_000 });
      const text = (await node.innerText()).trim();
      requireThat(text.length > 0, `${path}: rendered content is empty.`);
      if (path === '/pricing') {
        const model = page.locator('#root table tbody tr td:nth-child(2)').first();
        requireThat((await model.innerText()).trim(), `${path}: no pricing model row.`);
      }
      if (path === '/embed/docs') {
        await page.getByRole('heading', { name: /embeddable widgets|embed widgets|嵌入/i }).first()
          .waitFor({ state: 'visible', timeout: 10_000 });
        await page.locator('#root table tbody tr').first().waitFor({ state: 'visible', timeout: 10_000 });
      }
      summary(`Smoke ${path}: HTML 200 and rendered content.`);
    } finally {
      await page.close();
    }
  });

  const apis = {
    '/api/v1/public/overview?range=latest': data => data.filters?.selection?.range === 'latest' &&
      Number.isFinite(data.totalCostUsd) && Number.isFinite(data.totalEvents) && Array.isArray(data.tokenComposition),
    '/api/v1/health': data => data.service === 'aiusage' && Number.isInteger(data.schemaVersion) &&
      data.schemaVersion > 0 && Number.isFinite(Date.parse(data.time)),
  };
  for (const [path, valid] of Object.entries(apis)) checks.push((async () => {
    const response = await request(`${origin}${path}`, { redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { 'Cache-Control': 'no-cache' } });
    requireThat(response.status === 200 && /^application\/json\b/i.test(response.headers.get('content-type') ?? ''),
      `${path}: expected JSON 200.`);
    const data = await response.json();
    requireThat(data && valid(data), `${path}: unexpected response contract.`);
    summary(`Smoke ${path}: JSON 200 and contract OK.`);
  })());
  const failures = (await Promise.allSettled(checks)).filter(result => result.status === 'rejected');
  if (failures.length) throw new Error(`Production smoke failed; investigate, do not auto-rollback.\n${failures.map(result => result.reason.message).join('\n')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { chromium } = await import(pathToFileURL(`${process.env.RUNNER_TEMP}/release-smoke/node_modules/playwright/index.mjs`));
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block',
      extraHTTPHeaders: { 'Cache-Control': 'no-cache' } });
    // Never send mutating requests as part of production verification.
    await context.route('**/*', route => ['GET', 'HEAD'].includes(route.request().method()) ? route.continue() : route.abort());
    await smoke({ origin: 'https://token.overme.cn', context });
  } finally {
    await browser.close();
  }
}
