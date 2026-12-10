import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler';
import type { AntigravityEvent, IngestBreakdown, IngestDay } from '@aiusage/shared';
import { handleIngest } from './ingest.js';
import { signDeviceToken } from '../utils/token.js';
import type { Env } from '../types.js';

// No project Wrangler config, credentials, persistence or remote bindings.
let local: Awaited<ReturnType<typeof getPlatformProxy<Env>>>;
let DB: D1Database;
let dir: string;
const writer = '11111111-1111-4111-a111-111111111111';
const secret = 'test-only';
const date = '2026-10-01';
function row(model: string, ids = [1], project = 'p', tokens = 8): IngestBreakdown {
  const events: AntigravityEvent[] = ids.map(n => [n.toString(16).padStart(64,'0'),tokens,0,0,0,0]);
  return { product:'antigravity', provider:'google', channel:'ide', model, project, eventCount:ids.length,
    inputTokens:ids.length*tokens,cachedInputTokens:0, cacheWriteTokens:0,outputTokens:0,reasoningOutputTokens:0,antigravityEvents:events };
}
function day(revision: number, breakdowns: IngestBreakdown[], usageDate=date): IngestDay {
  return {usageDate, breakdowns, snapshotComplete:true, antigravitySnapshot:{version:1,writer,revision,sources:['f'.repeat(64)]}};
}
async function post(id: string, d: IngestDay, v=2) {
  const token = await signDeviceToken({deviceId:id,siteId:'local',tokenVersion:1,issuedAt:'test'}, secret);
  return handleIngest(new Request(`http://local/api/v${v}/ingest/daily`, {method:'POST', headers:{Authorization:`Bearer ${token}`},body:JSON.stringify({siteId:'local',device:{deviceId:id,appVersion:'test'},days:[d]})}), {DB,DEVICE_TOKEN_SECRET:secret} as Env);
}
async function device(id: string) {
  await DB.prepare("INSERT INTO devices(device_id,timezone,token_version,first_seen_at,last_seen_at) VALUES (?,'UTC',1,'x','x')").bind(id).run();
  return id;
}
async function rows(id:string, d=date) {return (await DB.prepare('SELECT model,input_tokens FROM daily_usage_breakdown WHERE device_id=? AND usage_date=? ORDER BY model').bind(id,d).all()).results;}
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(),'antigravity-d1-'));
  const configPath = join(dir,'wrangler.json');
  await writeFile(configPath, JSON.stringify({name:'isolated-f',compatibility_date:'2026-04-01',d1_databases:[{binding:'DB',database_name:'fixture',database_id:'00000000-0000-4000-8000-000000000000'}]}));
  local = await getPlatformProxy<Env>({configPath,remoteBindings:false,persist:false,envFiles:[]}); DB=local.env.DB;
  const migrations = new URL('../../migrations/', import.meta.url);
  for (const name of (await readdir(migrations)).sort()) {
    const sql = await readFile(new URL(name,migrations),'utf8');
    for (const q of unstable_splitSqlQuery(sql)) await DB.prepare(q).run();
  }
},30000);
afterAll(async () => {await local?.dispose(); if(dir) await rm(dir,{recursive:true,force:true});});

describe('authenticated ingest on local D1', () => {
  const scan = (model = 'gpt-5.6-sol', inputTokens = 100): IngestBreakdown => ({
    product:'codex', provider:'openai', channel:'cli', model, project:'unknown', eventCount:1,
    inputTokens, cachedInputTokens:0, cacheWriteTokens:0, outputTokens:20, reasoningOutputTokens:0,
  });
  const scanDay = (...breakdowns: IngestBreakdown[]): IngestDay => ({usageDate:date, snapshotComplete:true, breakdowns});

  it.each([1,2])('v%s reports legacy same-key token growth without committing any part of the conflicted day', async v => {
    const id = await device(`legacy-growth-${v}`);
    expect((await post(id, scanDay(scan()), 1)).status).toBe(200);
    expect((await post(id, scanDay(scan()), v)).status).toBe(200); // lost ACK / exact replay
    const before = await DB.prepare('SELECT * FROM daily_usage WHERE device_id=?').bind(id).first();
    const conflict = day(1,[row('new-agy'),scan('new-codex'),scan('gpt-5.6-sol',150)]);
    const incoming = v === 2 ? conflict : scanDay(scan('new-codex'),scan('gpt-5.6-sol',150));
    incoming.activity = { items: [{provider:'openai',product:'codex',source:'test',project:'unknown',kind:'user_message',name:'user',confidence:'exact',count:5}] };
    const response = await post(id, incoming, v);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({error:{code:'SCAN_CONFLICT',message:expect.stringContaining(date)}});
    expect(await rows(id)).toEqual([{model:'gpt-5.6-sol',input_tokens:100}]);
    expect(await DB.prepare('SELECT * FROM daily_usage WHERE device_id=?').bind(id).first()).toEqual(before);
    for (const table of ['antigravity_heads','antigravity_events','daily_activity_breakdown']) {
      expect(await DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE device_id=?`).bind(id).first('n')).toBe(0);
    }
    expect((await post(id,{...scanDay(scan()),usageDate:'2026-10-02'},v)).status).toBe(200);
    expect(await rows(id,'2026-10-02')).toEqual([{model:'gpt-5.6-sol',input_tokens:100}]);
  });

  it('rejects cost-only differences on legacy but commits growth and corrected costs on new v2 scanner rows', async () => {
    const legacy = await device('legacy-cost');
    const owned = await device('scanner-cost');
    const costRow = { ...scan(), costUSD:1, costSource:'provider_actual' as const };
    const corrected = {...costRow, costUSD:2};
    const costQuery = (id: string) => DB.prepare('SELECT input_tokens, reported_cost_usd, ingest_source FROM daily_usage_breakdown WHERE device_id=?').bind(id).first();
    expect((await post(legacy,scanDay(costRow),1)).status).toBe(200);
    const legacyBefore = await costQuery(legacy);
    expect((await post(legacy,scanDay(corrected),2)).status).toBe(409);
    expect(await costQuery(legacy)).toEqual(legacyBefore);
    expect((await post(owned,scanDay(costRow))).status).toBe(200);
    expect((await post(owned,scanDay(corrected))).status).toBe(200);
    const grown = {...corrected,inputTokens:200};
    expect((await post(owned,scanDay(grown))).status).toBe(200);
    expect((await post(owned,scanDay(grown))).status).toBe(200);
    expect(await costQuery(owned)).toEqual({input_tokens:200,reported_cost_usd:2,ingest_source:'scanner'});
    expect(await DB.prepare('SELECT input_tokens FROM daily_usage WHERE device_id=?').bind(owned).first('input_tokens')).toBe(200);
    expect((await post(owned,scanDay(costRow),1)).status).toBe(409); // older unversioned client
  });

  it('keeps exact replays distinct from independent imports and protects scanner rows with revaluation baselines', async () => {
    const id = await device('protected-scanner');
    expect((await post(id,scanDay(scan()))).status).toBe(200);
    await DB.prepare('UPDATE daily_usage_breakdown SET prior_estimated_cost_usd=1 WHERE device_id=?').bind(id).run();
    expect((await post(id,scanDay(scan()))).status).toBe(200);
    expect((await post(id,scanDay(scan('gpt-5.6-sol',150)))).status).toBe(409);
    const imported = {...scan(),model:'independent'};
    const partial = {...scanDay(imported), snapshotComplete:false, productScope:['codex']};
    expect((await post(id,partial)).status).toBe(200);
    expect((await post(id,partial)).status).toBe(200);
    const importCollision = await post(id,{...partial,breakdowns:[scan()]});
    expect(importCollision.status).toBe(409);
    expect(await importCollision.json()).toMatchObject({error:{code:'IMPORT_COLLISION'}});
    const scanCollision = await post(id,scanDay(imported));
    expect(scanCollision.status).toBe(409);
    expect(await scanCollision.json()).toMatchObject({error:{code:'SCAN_CONFLICT'}});
    expect(await rows(id)).toEqual([{model:'gpt-5.6-sol',input_tokens:100},{model:'independent',input_tokens:100}]);
  });
  it('replaces only witnessed local rows; replay after a lost acknowledgement, stale, pruned and smaller evidence', async () => {
    const id=await device('replace');
    expect((await post(id,day(1,[row('old',[1,2]),row('uncovered',[3],'other')]))).status).toBe(200);
    const next=day(3,[row('new',[1,2], 'p',9)]);
    expect((await post(id,next)).status).toBe(200); // simulate lost response at client
    expect((await post(id,next)).status).toBe(200);
    for(const bad of [day(2,[row('late',[1,2])]),day(3,[row('different',[1,2])]),day(4,[row('pruned',[1,4,5],'p',50)]),day(4,[row('smaller',[1,2])])]) {
      expect((await post(id,bad)).status).toBe(409);
    }
    const pruned=day(4,[row('same-event-other-copy',[1,2],'p',9)]);
    pruned.antigravitySnapshot!.sources=['e'.repeat(64)];
    expect((await post(id,pruned)).status).toBe(409);
    expect(await rows(id)).toEqual([{model:'new',input_tokens:18},{model:'uncovered',input_tokens:8}]);
    expect(await DB.prepare('SELECT input_tokens FROM daily_usage WHERE device_id=?').bind(id).first('input_tokens')).toBe(26);
  });
  it('checks totals and unique events; an empty manifest covers no historical project',async()=>{
    const id=await device('empty');
    expect((await post(id,day(1,[]))).status).toBe(200);
    expect((await post(id,day(2,[row('keep')]))).status).toBe(200);
    expect((await post(id,day(3,[]))).status).toBe(200);
    expect((await post(id,{usageDate:date,breakdowns:[]},1)).status).toBe(200);
    expect((await post(id,day(4,[{...row('bad'),inputTokens:0}]))).status).toBe(400);
    expect((await post(id,day(4,[row('a'),row('b')]))).status).toBe(400);
    expect(await rows(id)).toEqual([{model:'keep',input_tokens:8}]);
  });
  it('serializes competing revisions and rolls back DELETE, ledger and head when the later INSERT fails', async()=>{
    const id=await device('race');
    const repeated=await Promise.all([1,1].map(n=>post(id,day(n,[row('base')]))));
    expect(repeated.map(r=>r.status)).toEqual([200,200]);
    const responses=await Promise.all([2,3].map(n=>post(id,day(n,[row(`r${n}`)]))));
    expect(responses[1].status).toBe(200); expect([200,409]).toContain(responses[0].status);
    await DB.prepare("CREATE TRIGGER inject_failure BEFORE INSERT ON daily_usage_breakdown WHEN NEW.model='fail' BEGIN SELECT RAISE(ABORT,'injected'); END").run();
    await expect(post(id,day(4,[row('fail',[1,2])]))).rejects.toThrow(/injected/);
    expect(await rows(id)).toEqual([{model:'r3',input_tokens:8}]);
    expect(await DB.prepare('SELECT revision FROM antigravity_heads WHERE device_id=?').bind(id).first('revision')).toBe(3);
    expect((await post(id,day(4,[row('fixed')]))).status).toBe(200);
    await DB.prepare('UPDATE daily_usage_breakdown SET prior_estimated_cost_usd=1 WHERE device_id=?').bind(id).run();
    expect((await post(id,day(5,[row('lost-baseline')]))).status).toBe(409);
    expect(await rows(id)).toEqual([{model:'fixed',input_tokens:8}]);
  });
  it('protects unclassified history, independent imports, cross-day/device/project identity, and other products',async()=>{
    const id=await device('scope'), second=await device('other-device');
    const old={...row('legacy',[8],'unowned'),antigravityEvents:undefined};
    expect((await post(id,{usageDate:date,breakdowns:[old]},1)).status).toBe(200);
    expect((await post(id,day(1,[row('takeover',[8],'unowned')]))).status).toBe(409);
    const imported={...old,product:'claude-code',project:'unknown',channel:'cli' as const,model:'csv'};
    for(const b of [imported,{...imported,model:'api',channel:'api' as const}]) expect((await post(id,{usageDate:date,snapshotComplete:false,productScope:['claude-code'],breakdowns:[b]},1)).status).toBe(200);
    expect((await post(id,{usageDate:date,snapshotComplete:false,productScope:['claude-code'],breakdowns:[{...imported,inputTokens:1}]},1)).status).toBe(409);
    const importedAg={...old,model:'ag-csv',project:'p'};
    expect((await post(id,{usageDate:date,snapshotComplete:false,productScope:['antigravity'],breakdowns:[importedAg]},1)).status).toBe(200);
    expect((await post(id,day(1,[row('ag-csv')]))).status).toBe(409); // same primary key, different owner
    const local={...imported,model:'local',project:'elsewhere'};
    expect((await post(id,day(1,[row('managed'),local]))).status).toBe(200);
    expect((await post(second,day(1,[row('independent')]))).status).toBe(200);
    expect((await post(id,day(2,[row('new-day',[55])],'2026-10-02'))).status).toBe(200);
    expect((await post(id,day(3,[row('moved')],'2026-10-02'))).status).toBe(409);
    expect((await post(id,day(2,[row('reassigned',[1],'wrong')]))).status).toBe(409);
    const late = await post(id,{usageDate:date,breakdowns:[{...old,model:'late',project:'p'}]},1);
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({error:{code:'SCAN_CONFLICT'}});
    expect((await rows(id)).map(r=>r.model)).toEqual(['ag-csv','api','csv','legacy','local','managed']);
    expect(await rows(second)).toEqual([{model:'independent',input_tokens:8}]);
    expect(await rows(id,'2026-10-02')).toEqual([{model:'new-day',input_tokens:8}]);
  });
});
