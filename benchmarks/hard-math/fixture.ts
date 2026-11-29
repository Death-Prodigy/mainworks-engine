import { setTimeout as delay } from 'node:timers/promises';
import { emptyDispatchCursor } from '../../src/dispatch/cursor.js';
import { runDispatchTick } from '../../src/dispatch/tick.js';
import { runWorkerPull } from '../../src/dispatch/worker-pull.js';
import { masterConfigSchema } from '../../src/master/profiles.js';
import { atomicPrivateWrite, atomicPrivateText } from '../../src/master/config.js';
import { launchReview, readReviewLedger, reconcileReviews } from '../../src/reviewer.js';
import type { HeadlessExec } from '../../src/headless-session.js';
import { readReviewBinding } from '../../src/review-post.js';
import { reviewedDeliveries } from './receipt-schema.js';
import { masterRunSchema } from '../../src/master/profiles.js';
/** Controlled executors test the runner and real Mainworks gates; never model/agent evidence. */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { mergeWriterReads } from '../../src/daemon/cycle-merge-writer.js';
import { mergeHeads, runMergeTrial } from '../../src/merge-writer/executor.js';
import { trialHarness } from '../../src/merge-writer/trial-container.js';
import { defaultChildRun } from '../../src/child-runner.js';
import { git } from './process.js';
import { generate } from './generator.js';
import { components } from './work.js';
import { oracle, type OracleSession } from './oracle.js';
import type { RunContext } from './runner.js';

// Keep regexp/string escapes literal in the emitted controlled ES module.
const app=String.raw`document.querySelector('#form').addEventListener('submit',async event=>{event.preventDefault();const error=document.querySelector('#error'),results=document.querySelector('#results');error.textContent='';results.textContent='';try{const request={coefficients:document.querySelector('#coefficients').value.trim().split(/\s+/),precisionBits:Number(document.querySelector('#precisionBits').value)};const response=await fetch('/roots',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jobs:[request]})});const body=await response.json(),result=body.results?.[0];if(body.error||result.error){error.textContent=(body.error||result.error).code;return;}results.textContent=result.roots.map(root=>root.lo.n+'/'+root.lo.d+' .. '+root.hi.n+'/'+root.hi.d+' multiplicity '+root.multiplicity).join('\n');}catch(e){error.textContent=String(e);}});`+'\n';
/**
 * The wall clock of one controlled run. Measured canonical trials take ~22s each, so the repair
 * run's eight merges alone need ~175s; its clock still ends inside the test runner's 300s per-file
 * bound, so an overrun is a receipt with its reason, not a killed file (GY-3206).
 */
export const controlledWallClockSeconds={standard:90,repair:270};
/** An oracle lookup fixture for controlled tests only; never an implementation solver. */
export async function writeControlledArtifact(root:string,python:string,oracleFile:string,signal?:AbortSignal,seeds:readonly number[]=[1,2,3],oracleSession?:OracleSession,precomputed?:Promise<any[]>) {
  const samples=seeds.flatMap(seed=>generate(seed));
  const inputs=samples.map(request=>({request,reference:true}));
  const refs=precomputed?await precomputed:(oracleSession?await oracleSession.call(inputs,signal):await oracle(python,inputs,oracleFile,signal));
  const {parseRequest}=await import(new URL('./seed/src/contract.mjs',import.meta.url).href);
  const table=Object.fromEntries(samples.map((sample,i)=>[parseRequest(sample).coefficients.map(String).join(','),refs[i]]));
  await writeFile(join(root,'src/solver.mjs'),`import {parseRequest} from './contract.mjs';\nconst table=${JSON.stringify(table)};\nexport function solve(value){const {coefficients}=parseRequest(value);if(coefficients.length===1)return {roots:[]};const result=table[coefficients.map(String).join(',')];if(!result)throw {code:'INVALID_REQUEST'};return result;}\n`);
  await writeFile(join(root,'public/app.mjs'),app);
}
/**
 * Runs a generated e2e-trial script in this process. Its nonce comes from the trial's input, not
 * this process's stdin, which never closes under the test runner, and its verdict line is returned
 * as the output the trial parses (GY-3920).
 */
export async function importTrialScript(script:string,input:string,sourceRoot:string):Promise<string> {
  const source=await readFile(script,'utf8'),stdin="readFileSync(0, 'utf8')",verdict='process.stdout.write(';
  if(!source.includes(stdin) || !source.includes(verdict)) throw new Error(`${script} no longer reads its nonce from stdin and writes its verdict to stdout`);
  await writeFile(script,source.replaceAll(trialHarness,sourceRoot).replace(stdin,JSON.stringify(input)).replace(verdict,'export const output=('));
  return (await import(pathToFileURL(script).href)).output;
}
const certificationFailure=(c:RunContext)=>JSON.stringify(c.receipt.failures.filter(f=>f.component==='integration').at(-1),null,2);
export async function fixtureExecutor(c:RunContext,options:{missingDelivery?:boolean;incorrectArtifact?:boolean;injectRepair?:boolean;haltAfterClaims?:boolean;waitAfterClaims?:boolean;nativePostMerge?:boolean}={}) {
  const trials=join(c.directory,'trials');await mkdir(trials);
  await c.plane.call('agent-registry/apply',c.coordinator,{
    runtimes:[{name:'controlled-fixture',launch:{kind:'codex'}}],
    models:[{name:'fixture-expensive',capability:{tier:'strong'},cost:{inputPerMTok:5,outputPerMTok:10}},{name:'fixture-cheap',capability:{tier:'strong'},cost:{inputPerMTok:1,outputPerMTok:2}}],
    accounts:[{name:'fixture-limited',runtime:'controlled-fixture',model:'fixture-cheap',credential:{host:'scratch',home:null},maxSessions:1},...c.workers.map((_,i)=>({name:`fixture-${i}`,runtime:'controlled-fixture',model:i===0?'fixture-cheap':'fixture-expensive',credential:{host:'scratch',home:null},maxSessions:1}))],
    roles:[{name:'worker',accounts:['fixture-limited',...c.workers.map((_,i)=>`fixture-${i}`)],concurrency:3}],reason:'Controlled deterministic executor fixtures; no real coding agents or paid usage',
  });
  await c.plane.call('agent-registry/accounts/fixture-limited/quota',c.coordinator,{quota:{loggedIn:true,state:'exhausted',usage:[],resetsAt:new Date(Date.now()+3600_000).toISOString(),reason:'Controlled availability routing fault'},reason:'Exercise existing unavailable-account skip'});
  // Controlled fixtures test the real merge-writer, e2e and control-plane gates without spinning up
  // 24 Docker containers across 8 components for node --check, e2e:workbench and 1 contract test (GY-3818).
  const runTrialDirect:Parameters<typeof runMergeTrial>[0]['run']=async(program,args,options)=>{
    const mapped=args.map(arg=>arg.startsWith(`${trialHarness}/`)?`${c.config.sourceRoot}${arg.slice(trialHarness.length)}`:arg);
    const script=mapped.at(-1);
    // Run the generated e2e-trial script in-process instead of cold-starting tsx 8 times.
    if(program==='node' && script?.endsWith('/run.mjs')) return importTrialScript(script,String(options?.input??''),c.config.sourceRoot);
    if(program==='npm' && options?.cwd) {
      // Run the seed's own package script without npm's ~0.3s start, twice per merge (GY-3848).
      const [name,...rest]=mapped[0]==='run'?mapped.slice(1):mapped;
      const script:string=JSON.parse(await readFile(join(options.cwd,'package.json'),'utf8')).scripts[name];
      const checks=name==='build' && !rest.length ? script.split('&&').map(part=>part.trim()) : [];
      if(checks.length>1 && checks.every(part=>/^node --check \S+$/.test(part))) {
        await Promise.all(checks.map(part=>defaultChildRun(process.execPath,['--check',part.slice('node --check '.length)],{...options,wrapper:[]})));
        return '';
      }
      return defaultChildRun('sh',['-c',`${script} "$@"`,'sh',...rest.filter(arg=>arg!=='--')],{...options,wrapper:[]});
    }
    return defaultChildRun(program,mapped,{...options,wrapper:[]});
  };
  const writer=mergeWriterReads({baseBranch:'main',repository:'scratch/hard-math',run:masterRunSchema.parse({mergeWriter:{deployKeyFile:join(c.install,'unused')}})},c.root,defaultChildRun,{
    base:trials,
    trial:input=>runMergeTrial({...input,run:runTrialDirect,checkoutRoots:[trials],temporaryRoots:[trials],retries:0,hidden:[c.install,c.config.oracleDirectory,join(c.config.sourceRoot,'.graphyard')]}),
    record:(item,event)=>c.plane.call(`work/${item.id}/merge-record`,c.coordinator,event),
  });
  type Attempt={work:typeof c.receipt.work[number];item:any;worker:typeof c.workers[number];directory:string;branch:string;selection:any};
  // Pre-warm the seed's reference table on the persistent oracle while Wave 1/2 run (GY-4252).
  const precomputedRefs=!(options.incorrectArtifact || options.haltAfterClaims || options.waitAfterClaims)
    ? c.oracle.call(generate(c.config.seed).map(request=>({request,reference:true})),c.signal)
    : undefined;
  precomputedRefs?.catch(()=>{});
  let waveBaseTip:Promise<string>|null=Promise.resolve(c.receipt.startingCommit);
  const claim=async(work:typeof c.receipt.work[number],index:number):Promise<Attempt>=>{
    const worker=c.workers[index%c.workers.length];
    const selected=await runWorkerPull(()=>c.plane.call('assignments/claim',worker.token,{work:work.id}),{intervalMs:50,maxPolls:600,signal:c.signal});
    c.signal.throwIfAborted();
    assert.equal(selected.assigned?.id,work.id,JSON.stringify(selected));
    const item=await c.plane.call(`work/${work.id}`,c.coordinator),epoch=item.epoch;
    const previous=item.submission?item.workspaces.find((w:any)=>w.epoch===item.submission.epoch):null;
    const branch=previous?.branch??`graphyard/${item.key.toLowerCase()}-${epoch}`;
    const directory=join(c.directory,`${item.key}-${epoch}`);
    const baseTip=await (waveBaseTip??=writer.fetch());
    const [,selection]=await Promise.all([
      (async()=>{
        if(previous) {
          await git(previous.path,'checkout','--detach');
          await git(c.root,'worktree','add','-q',directory,branch);
          await git(directory,'merge','--no-edit',baseTip);
        } else await git(c.root,'worktree','add','-q','-b',branch,directory,baseTip);
        await c.plane.call(`work/${item.id}/workspace`,worker.token,{epoch,branch,host:'scratch',path:directory});
      })(),
      c.plane.call('agent-registry/select',c.coordinator,{role:'worker',host:'scratch',work:item.key,principal:worker.id}),
    ]);
    assert.equal(selection.selected,true,JSON.stringify(selection));
    assert.notEqual(selection.account.name,'fixture-limited');
    await c.plane.call(`work/${item.id}/session`,worker.token,{id:`${worker.id}:${epoch}`,kind:'implementation',principal:worker.id,epoch,runtime:'controlled-fixture',host:'scratch',agentName:`fixture-${index}`,subject:`Controlled executor ${work.component}`,workspace:item.key,state:'running'});
    return {work,item,worker,directory,branch,selection};
  };
  const submit=async(a:Attempt,correct:boolean)=>{
    await mkdir(join(a.directory,'fixture'),{recursive:true});
    await writeFile(join(a.directory,'fixture',`${a.work.component}.txt`),`Controlled executor fixture: ${a.work.component}; correct=${correct}\n`);
    if(a.work.component==='integration'||a.work.component==='single') {
      if(correct) {
        await writeControlledArtifact(a.directory,c.config.oraclePython,c.oracleFile,c.signal,[c.config.seed],c.oracle,precomputedRefs);
      }
    }
    await git(a.directory,'add','.');await git(a.directory,'commit','-q','-m',`Controlled ${a.work.component} ${correct?'fixture':'negative fixture'}`);
    const head=await git(a.directory,'rev-parse','HEAD');
    const item=await c.plane.call(`work/${a.item.id}/submit`,a.worker.token,{epoch:a.item.epoch,head});
    assert.equal(item.lease,null);
    await Promise.all([
      c.plane.call(`work/${a.item.id}/session`,c.coordinator,{id:`${a.worker.id}:${a.item.epoch}`,kind:'implementation',principal:a.worker.id,runtime:'controlled-fixture',host:'scratch',subject:'Controlled executor finished',state:'finished',outcome:'submitted'}),
      c.plane.call(`agent-registry/sessions/${a.selection.session.id}/end`,c.coordinator,{reason:'Controlled executor submitted'}),
    ]);
    return item;
  };
  // A verdict rules on every criterion (GY-3641).
  const rulings=(item:any)=>(item.criteria??[]).map((criterion:any)=>`${criterion.id} met — controlled fixture.`).join('\n');
  const proofAndReview=async(item:any)=>{
    // Execute the submitted checkout's contract module and negative assertion in-process instead of
    // cold-starting 16 node processes across 8 items; runMergeTrial still runs tests/contract.test.mjs
    // in its own node --test process for every shared trial (GY-4252).
    const directory=item.workspaces.find((w:any)=>w.epoch===item.submission.epoch).path;
    const {parseRequest}=await import(pathToFileURL(join(directory,'src/contract.mjs')).href);
    assert.deepEqual(parseRequest({coefficients:['0','1','-2'],precisionBits:64}),{coefficients:[1n,-2n],precisionBits:64});
    assert.throws(()=>parseRequest({coefficients:['0'],precisionBits:64}),{code:'ZERO_POLYNOMIAL'});
    await c.plane.call(`work/${item.id}/evidence`,c.producer,{proof:'unit:workbench-contract',sha:item.candidate.sha,baseSha:item.candidate.baseSha,policyRevision:item.policyRevision,result:'pass',executed:1,skipped:0,exercise:{behaviour:'Contract fixture without zero polynomial rejection',result:'fail',executed:1}});
    if(options.nativePostMerge) return c.plane.call(`work/${item.id}`,c.coordinator);
    const reviewToken=randomBytes(32).toString('hex');
    await c.plane.call(`work/${item.id}/review-launch`,c.coordinator,{reviewer:'controlled-independent-reviewer',head:item.candidate.sha,baseTip:item.observation.mergeBase??item.candidate.baseSha,tokenHash:createHash('sha256').update(reviewToken).digest('hex'),expiresAt:new Date(Date.now()+120_000).toISOString()});
    await c.plane.call(`work/${item.id}/review-verdict`,reviewToken,{event:'APPROVE',body:`Controlled fixture review; not a real coding-agent review.\n${rulings(item)}`,sha:item.candidate.sha,token:reviewToken});
    const reviewed=await c.plane.call(`work/${item.id}`,c.coordinator);
    assert.ok(reviewed.observation.reviews.some((r:any)=>r.sha===item.candidate.sha && r.state==='APPROVED' && r.reviewer==='controlled-independent-reviewer'),'fixture obtains independent exact-head approval before its canonical merge call');
    return reviewed;
  };
  // Team fixtures hold three independent worktrees together; negative single fixtures hold one.
  const first=await Promise.all(c.receipt.work.slice(0,3).map(claim));
  if(options.haltAfterClaims || options.waitAfterClaims) {
    await c.snapshot();
    if(options.waitAfterClaims) await delay(180_000,undefined,{signal:c.signal});
    return;
  }
  // Ready heads land together, one trial per batch of up to four, as the writer's line lands them (GY-3625):
  // a trial for each of the eight components alone was the largest share of this run (GY-4064).
  let ready:{component:string;item:any}[]=[];
  const land=async()=>{
    let landedTip:string|null=null;
    for(const result of await mergeHeads(writer,ready.map(r=>r.item))) {if('error' in result) throw result.error;assert.equal(result.outcome.outcome,'merged',JSON.stringify(result.outcome));landedTip=result.outcome.mergeSha;}
    ready=[];
    waveBaseTip=landedTip?Promise.resolve(landedTip):null;
  };
  let index=0;
  while(index<c.receipt.work.length) {
    const wave:{work:typeof c.receipt.work[number];i:number}[]=[];
    while(index<c.receipt.work.length) {
      const work=c.receipt.work[index],depends:readonly string[]=components.find(x=>x.id===work.component)?.depends??[];
      if(ready.some(r=>depends.includes(r.component)) || wave.some(w=>depends.includes(w.work.component))) break;
      wave.push({work,i:index++});
    }
    const runOne=async({work,i}:{work:typeof c.receipt.work[number];i:number},slot:number)=>{
      let attempt=i<3?first[i]:await claim(work,slot);
      let item=await submit(attempt,!(options.incorrectArtifact || options.injectRepair && work.component==='integration'));
      if(work.component==='integration'||work.component==='single') {
        if(options.injectRepair && work.component==='integration') {
          assert.equal(await c.certify(item),false,`known bad starter must fail the external producer: ${certificationFailure(c)}`);
          item=await c.plane.call(`work/${item.id}`,c.coordinator);
          assert.ok(item.evidence.some((e:any)=>e.proof==='manual:certified-artifact' && e.trusted && e.result==='fail'));
          assert.equal(item.delivery??null,null,'controlled failed certification is retained before rework and any canonical merge call');
          await c.plane.call(`work/${item.id}/rework`,c.operator,{reason:'External exact oracle rejected controlled integration fault',previousWorkerStopped:true});
          attempt=await claim(work,slot);item=await submit(attempt,true);
        }
        if(!options.incorrectArtifact) assert.equal(await c.certify(item),true,`correct fixture is independently certified: ${certificationFailure(c)}`);
        else {assert.equal(await c.certify(item),false);return 'stop' as const;}
        if(options.missingDelivery) return 'stop' as const;
      }
      ready.push({component:work.component,item:await proofAndReview(item)});
      return 'ok' as const;
    };
    // Run independent wave items concurrently on distinct worker slots instead of serially (GY-4219).
    let cursor=0,stopped=false;
    await Promise.all(Array.from({length:Math.min(c.workers.length,wave.length)},async(_,slot)=>{
      while(cursor<wave.length && !stopped) {
        const entry=wave[cursor++];
        if(await runOne(entry,entry.i<3?entry.i:slot)==='stop') stopped=true;
      }
    }));
    if(stopped) return;
    if(index<c.receipt.work.length) {
      await land();
      const nextIds:string[]=[];
      for(let j=index;j<c.receipt.work.length;j++) {
        const w=c.receipt.work[j],depends:readonly string[]=components.find(x=>x.id===w.component)?.depends??[];
        if(c.receipt.work.slice(index,j).some(prev=>depends.includes(prev.component))) break;
        nextIds.push(w.id);
      }
      await Promise.all(nextIds.map(id=>c.plane.call(`work/${id}/resync`,c.coordinator,{})));
    }
  }
  await land();
  let latestWork=await c.snapshot();
  if(options.nativePostMerge) {
    assert.ok(c.receipt.work.every(w=>w.merge));
    assert.equal(reviewedDeliveries(c.receipt.work),false,'final merge must not end coordination before review dispatch');
    assert.ok(c.receipt.work.some(w=>w.candidate!==w.merge),'concurrent branches exercise distinct candidate and merge SHAs');
    for(const work of c.receipt.work) {
      const item=work.record as any;
      assert.equal(item.mergeLedger.risk,'normal');
      assert.equal(item.postMergeReview,'owed');
      assert.deepEqual(item.observation.reviews,[],'no pre-approved fixture shortcut');
    }
    // The registry is the only authority for review slots (GY-3030): the reviewer role joins the fleet now that every worker session ended.
    const fleet=await c.plane.call('agent-registry/document',c.coordinator);
    await c.plane.call('agent-registry/apply',c.coordinator,{runtimes:[...fleet.runtimes,{name:'controlled-reviewer',launch:{kind:'claude'}}],models:fleet.models,
      accounts:[...fleet.accounts.map(({quota,quotaDecision,smoke,unjudged,...a}:any)=>a),{name:'fixture-reviewer',runtime:'controlled-reviewer',model:'fixture-cheap',credential:{host:'scratch',home:null}}],
      roles:[...fleet.roles,{name:'reviewer',accounts:['fixture-reviewer'],concurrency:16}],reason:'Controlled independent reviewer for native post-merge review dispatch'});
    const credentialFile=join(c.install,'fixture-review-coordinator.token');
    await atomicPrivateText(credentialFile,c.coordinator);
    const config=masterConfigSchema.parse({version:1,url:c.plane.url,credentialFile,cliPath:join(c.config.sourceRoot,'bin/graphyard.mjs'),repository:'scratch/hard-math',baseBranch:'main',githubAppId:0,hostId:'scratch',masterAgentName:'fixture-master',herdrWorkspace:'fixture-review',workers:[],
      reviewers:[{name:'fixture-reviewer',agentName:'controlled-independent-reviewer',kind:'claude',concurrency:16}],run:{worktreeRoot:join(c.directory,'review-worktrees')}});
    await mkdir(join(c.root,'.graphyard'),{recursive:true});
    await atomicPrivateWrite(join(c.root,'.graphyard/master.json'),config);
    const cursor=emptyDispatchCursor(config);
    // Replace only the AI runtime: dispatch, session binding, launch registration and verdict ingestion are native.
    const runtime=(_command:string,args:string[])=>JSON.stringify({result:args[0]==='pane' && args[1]==='list'?{panes:[]}:{}});
    c.fixtureRuntime=runtime;
    // The headless reviewer's model call: it holds until stopped, so this regression posts each verdict itself.
    const headless:HeadlessExec=(_command,_args,options)=>new Promise((_resolve,reject)=>options.signal.addEventListener('abort',()=>reject(new Error('fixture review stopped')),{once:true}));
    const effects={snapshot:async()=>({work:latestWork,now:new Date().toISOString()}),agents:()=>[],
      credentials:async(profiles:{name:string}[])=>Object.fromEntries(profiles.map(p=>[p.name,{available:true,reason:null}])),
      reconcileReviews:async()=>reconcileReviews(c.root,config,{run:runtime,work:latestWork,agents:[]}),reconcileProducers:async()=>({producers:[]}),launchReview:async()=>{},launchProducer:async()=>{},persist:async()=>{},
      launchPostMergeReview:(item:any,request:any,profile:any,_agents:any,at:string)=>launchReview(c.root,item,profile.name,[],at,{run:runtime,headless,headlessStartupMs:0,requestId:request.id,postMerge:{mergeSha:request.sha,baseTip:request.baseSha}}),
    };
    const tick=await runDispatchTick(config,cursor,effects);
    assert.deepEqual(tick.refused,[],JSON.stringify(tick.refused));
    assert.equal(tick.launched.length,c.receipt.work.length,JSON.stringify(tick));
    latestWork=await c.snapshot();
    assert.equal(reviewedDeliveries(c.receipt.work),false,'a pending launched review is not approval');
    await Promise.all((await readReviewLedger(c.root)).reviews.filter(r=>r.state==='pending').map(async r=>{
      const binding=await readReviewBinding(r.sessionDirectory);
      const work=c.receipt.work.find(w=>w.key===binding.key)!;
      assert.equal(binding.sha,work.merge);
      assert.equal(binding.baseTip,(work.record as any).mergeLedger.baseTip);
      await c.plane.call(`work/${work.id}/review-verdict`,binding.verdictToken!,{event:'APPROVE',body:`Controlled native post-merge regression; no real coding-agent review.\n${rulings(work.record)}`,sha:binding.sha,token:binding.verdictToken});
    }));
    latestWork=await c.snapshot();
    assert.equal(reviewedDeliveries(c.receipt.work),true,'only completed exact merge approvals permit loop termination');
    const settled=await runDispatchTick(config,cursor,effects);
    assert.equal(settled.launched.length,0,'settled reviews do not relaunch');
  }
}
