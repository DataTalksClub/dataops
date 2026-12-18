import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
const scratch=resolve(__dirname,'../../.tmp/model-tests');
function tmpdir():string {mkdirSync(scratch,{recursive:true});return scratch;}
import {OPERATING_MODEL_STALE_EVENT,configureOperatingModelStoreForTests,handleOperatingModelRoutes} from '../src/routes/operatingModel';
import {syntheticKnowledge} from './helpers/knowledge';

import { KnowledgeStore } from '../src/docs/knowledgeStore';
import { loadOperatingModelSnapshot, parseCsv } from '../src/operatingModel/loader';
import { getClient } from '../src/db/client';
import { createTables } from '../scripts/local-dynamodb';
import { startLocal, stopLocal } from '../scripts/local-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

function write(root: string, path: string, body: string): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body);
}

describe('operating model definition projection', () => {
  const roots: string[] = [];
  let client: DynamoDBDocumentClient;
  before(async () => { client = await getClient(await startLocal()); await createTables(client); });
  after(async () => { await stopLocal(); });
  afterEach(() => { configureOperatingModelStoreForTests(null);while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

  it('parses quoted CSV fields without splitting authored display text', () => {
    assert.deepStrictEqual(parseCsv('id,title\nW01,"One, two"\n'), [{ id: 'W01', title: 'One, two' }]);
  });

  it('projects work sessions while excluding calendar breaks', async () => {
    const root = mkdtempSync(join(tmpdir(), 'operating-model-'));
    roots.push(root);
    write(root, 'content/model/system-overview.md', '---\nid: system.example\ndoc_type: system-overview\ntitle: Example\n---\n');
    write(root, 'content/00-start-here/operating-model/reference/lifecycles/example.md', '---\nid: lifecycle.example\ndoc_type: reference\ntitle: Example lifecycle\n---\n');
    write(root, '_docs/operating-model/business-unit-registry.yaml', 'business_units:\n  - id: BU-X\n    tag: bu-x\n    name: Unit\n    role: Role\n');
    write(root, '_docs/operating-model/function-registry.yaml', 'functions:\n  - id: F01\n    slug: example\n    name: Example\n    manager_role: example-manager\n    manager_title: Example Manager\n    outcome: Outcome\n');
    write(root, '_docs/operating-model/system-function-map.csv', 'system_id,title,function_id,recommended_manager_role,status,criticality,path\nsystem.example,Example,F01,example-manager,proposed,core,content/model/system-overview.md\n');
    write(root, '_docs/operating-model/system-gap-register.csv', 'gap_id,priority,function_id,title,outcome,reason,business_units,proposed_system_id,skeleton_included,proposed_path,roadmap_week,status\nG001,P0,F01,Gap,Outcome,Reason,x,system.example,yes,content/model/system-overview.md,W01,draft-gap\n');
    write(root, '_docs/operating-model/weekly-roadmap.csv', 'week,date,work_status,title,goal,outputs,human_decisions,agent_work,definition_of_done,target_paths\nW01,2026-09-10,systems-day,Session,Goal,Outputs,Decisions,Agent work,Done,content/model\nBREAK-1,2026-09-17,no-work,Break,None,None,None,None,None,—\n');
    write(root, '_docs/operating-model/asset-register.csv', 'asset_id,asset,type,primary_unit,secondary_units,owner,source_of_truth,status,separation_treatment,open_decision\nasset-1,Brand,brand,BU-X,,Owner,Registry,known,Transfer,\n');
    write(root, '_docs/operating-model/dependency-register.csv', 'dependency_id,consumer_unit,provider,dependency,risk,mitigation,roadmap\nDEP-1,BU-X,Owner,Distribution,Risk,Mitigation,W01\n');
    const store = new KnowledgeStore({cacheDir:root});
    const before = process.env.DTC_OFFLINE;
    process.env.DTC_OFFLINE = '1';
    try {
      const model = await loadOperatingModelSnapshot(store);
      assert.equal(model.roadmap.sessions.length, 1);
      assert.equal(model.roadmap.sessions[0].id, 'W01');
      assert.equal(model.gaps[0].schedule.kind, 'session');
      assert.equal(model.lifecycles.length, 1);
      assert.equal(model.assets.length, 1);
      assert.equal(model.dependencies.length, 1);
      // Session Card Templates are retired in the knowledge repository: the
      // roadmap is a document schedule and no workflow-templates/ file backs it.
      assert.equal(existsSync(join(root, 'workflow-templates')), false);
      assert.equal(model.roadmap.sessions[0].documentId, 'reference.start-here.roadmap.q4-2026.week-01-2026-09-10');
      assert.equal('checklist' in model.roadmap.sessions[0], false);
      assert.equal('templateType' in model.roadmap.sessions[0], false);
      const files:Record<string,Uint8Array>={};
      function collect(dir:string,prefix=''):void {for(const e of readdirSync(dir,{withFileTypes:true})) {
        if(e.isDirectory())collect(join(dir,e.name),prefix+e.name+'/');else files[prefix+e.name]=readFileSync(join(dir,e.name));
      }}
      collect(root);
      const fixture=syntheticKnowledge(files,join(root,'cache'));
      configureOperatingModelStoreForTests(()=>new KnowledgeStore({bucket:fixture.store.bucket,client:fixture.s3 as any,cacheDir:join(root,'cache'),offline:false}));
      const first=await handleOperatingModelRoutes({path:'/api/operating-model',httpMethod:'GET'},client);
      assert.equal(first?.statusCode,200);const previous=JSON.parse(first!.body).model;
      const roadmapPath='_docs/operating-model/weekly-roadmap.csv';
      await fixture.store.pin();
      const pinned=new KnowledgeStore({bucket:fixture.store.bucket,client:fixture.s3 as any,cacheDir:join(root,'cache'),offline:false});await pinned.pin();
      await fixture.store.publish([{path:roadmapPath,bytes:Buffer.from(files[roadmapPath]).toString().replace('systems-day,Session,','systems-day,Updated session,')}],fixture.publication.revision,'actor','Update roadmap');
      const fresh=await handleOperatingModelRoutes({path:'/api/operating-model',httpMethod:'GET'},client);
      const next=JSON.parse(fresh!.body).model;assert.notEqual(next.revision,previous.revision);assert.equal(next.roadmap.sessions[0].title,'Updated session');
      assert.match(await pinned.readFile(roadmapPath),/systems-day,Session,/);

      // The store stops answering: the last good definitions are still served,
      // marked stale, and the reason is logged rather than sent.
      const warnings:string[]=[];const warn=console.warn;console.warn=(line:unknown)=>{warnings.push(String(line));};
      fixture.s3.failKey='active.json';
      try {
        const stale=await handleOperatingModelRoutes({path:'/api/operating-model',httpMethod:'GET'},client);
        assert.equal(stale?.statusCode,200);
        const served=JSON.parse(stale!.body).model;
        assert.equal(served.freshness,'stale');assert.equal(served.revision,next.revision);
        assert.doesNotMatch(stale!.body,/Injected storage failure/);
      } finally {console.warn=warn;}
      const logged=JSON.parse(warnings.find(line=>line.includes(OPERATING_MODEL_STALE_EVENT))||'{}');
      assert.equal(logged.servedRevision,next.revision);
      assert.equal(logged.error.message,'Injected storage failure');
    } finally {
      if (before === undefined) delete process.env.DTC_OFFLINE;
      else process.env.DTC_OFFLINE = before;
    }
  });
  it('names the missing definition file in the logged error and keeps it out of the response', async () => {
    const root = mkdtempSync(join(tmpdir(), 'operating-model-'));
    roots.push(root);
    write(root, 'content/model/system-overview.md', '---\nid: system.example\ndoc_type: system-overview\ntitle: Example\n---\n');
    write(root, '_docs/operating-model/business-unit-registry.yaml', 'business_units: []\n');
    const errors:string[]=[];const error=console.error;console.error=(line:unknown)=>{errors.push(String(line));};
    configureOperatingModelStoreForTests(()=>new KnowledgeStore({cacheDir:root,offline:true}));
    try {
      await assert.rejects(loadOperatingModelSnapshot(new KnowledgeStore({cacheDir:root,offline:true})), (thrown:Error&{cause?:NodeJS.ErrnoException}) => {
        assert.match(thrown.message,/^Operating model definition is unreadable: _docs\/operating-model\/[a-z-]+\.(yaml|csv)$/);
        assert.equal(thrown.cause?.code,'ENOENT');
        return true;
      });
      const response=await handleOperatingModelRoutes({path:'/api/operating-model',httpMethod:'GET'},client);
      assert.equal(response?.statusCode,503);
      assert.deepStrictEqual(JSON.parse(response!.body),{error:'Operating model definitions are unavailable'});
    } finally {console.error=error;}
    assert.ok(errors.some(line=>line.includes('Operating model definition is unreadable: _docs/operating-model/')));
  });
});
