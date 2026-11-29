import { spawn } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { trialConfinement, trialEnvironment } from '../../src/merge-writer/trial.js';
import { freePort } from '../../src/cli/test-isolation.js';
import { command } from './process.js';
import { generate } from './generator.js';
import { oracle, type OracleSession } from './oracle.js';
import { verifyDisplayedRoots } from './display.js';
import type { Receipt } from './receipt-schema.js';

/** All artifact code executes behind the ordinary credential-free trial boundary. */
export async function verifyArtifact(input:{root:string;sha:string;seed:number;python:string;oracleSource:string;oracleDigest:string;scratch:string;hidden:string[];signal?:AbortSignal;oracle?:OracleSession}):Promise<NonNullable<Receipt['artifact']>> {
  // An exact-oracle rejection stops the served contract checks that run beside it.
  const rejected=new AbortController();input={...input,signal:AbortSignal.any([rejected.signal,...(input.signal?[input.signal]:[])])};
  input.signal?.throwIfAborted();
  const signal=(ms:number)=>AbortSignal.any([AbortSignal.timeout(ms),...(input.signal?[input.signal]:[])]);
  await mkdir(input.scratch,{recursive:true});
  const wrapper=trialConfinement([...input.hidden,dirname(dirname(resolve(input.python)))],[input.root,input.scratch]);
  const env={...trialEnvironment(process.env),HOME:input.scratch,TMPDIR:input.scratch};
  const run=(args:string[],stdin='')=>command(wrapper[0],[...wrapper.slice(1),process.execPath,...args],{cwd:input.root,input:stdin,env,includeStdout:true,signal:input.signal});
  const buildScript=JSON.parse(await readFile(join(input.root,'package.json'),'utf8')).scripts?.build;
  const samples=generate(input.seed), requests=samples.map(({coefficients,precisionBits})=>({coefficients,precisionBits}));
  const cliInput=requests.map(r=>JSON.stringify(r)).join('\n')+'\n';
  let cli:{stdout:string};
  if(buildScript) {
    // Run the build check and CLI invocation inside one confined bwrap+Landlock wrapper so
    // certify-bad and certify-good each pay bwrap + python3 -I -S startup once instead of twice (GY-4252).
    cli=await command(wrapper[0],[...wrapper.slice(1),'/bin/sh','-c',`(${buildScript}) </dev/null >/dev/null && exec "$1" src/cli.mjs`,'sh',process.execPath],{cwd:input.root,env,input:cliInput,includeStdout:true,signal:input.signal});
  } else {
    await command(wrapper[0],[...wrapper.slice(1),'npm','run','build'],{cwd:input.root,env,includeStdout:true,signal:input.signal});
    cli=await run(['src/cli.mjs'],cliInput);
  }
  const answers=cli.stdout.trim().split('\n').map(line=>JSON.parse(line));
  if(answers.length!==requests.length) throw new Error('CLI omitted results');
  // Check fast samples first (1 ms to reject an empty-root starter, ~15 ms to pass) so a known-bad
  // candidate fails before spawning invalid-CLI, server or Chromium; the heavy degree-32 sample still
  // runs in parallel with the served HTTP/browser contract checks (GY-4252).
  const oracleInputs=requests.map((request,i)=>({request,output:answers[i]}));
  const checkOracle=(batch:typeof oracleInputs)=>
    (input.oracle?input.oracle.call(batch,input.signal,{failFast:true}):oracle(input.python,batch,input.oracleSource,input.signal)).then(checks=>{
      if(checks.some(check=>!check.pass)) throw new Error(`CLI exact oracle rejected: ${JSON.stringify(checks)}`);
    });
  const fastOracle=oracleInputs.filter(entry=>entry.request.coefficients.length<=20);
  const heavyOracle=oracleInputs.filter(entry=>entry.request.coefficients.length>20);
  if(fastOracle.length) await checkOracle(fastOracle);
  const certified=(heavyOracle.length?checkOracle(heavyOracle):Promise.resolve()).catch(error=>{rejected.abort(error);throw error;});
  const contract=(async()=>{
    // Run the invalid-CLI check, server startup + API checks, and Chromium launch in parallel (GY-4252).
    const invalidCheck=(async()=>{
      const invalid=await command(wrapper[0],[...wrapper.slice(1),process.execPath,'src/cli.mjs'],{cwd:input.root,env,includeStdout:true,signal:input.signal,input:'{\n'+JSON.stringify({coefficients:['0'],precisionBits:64})+'\n'+JSON.stringify({coefficients:['1'],precisionBits:64})+'\n',allowFailure:true});
      const errors=invalid.stdout.trim().split('\n').map(line=>JSON.parse(line));
      if(invalid.code===0 || errors[0]?.error?.code!=='INVALID_JSON' || errors[1]?.error?.code!=='ZERO_POLYNOMIAL' || errors[2]?.roots?.length!==0) throw new Error('CLI error/continuation contract failed');
    })();
    invalidCheck.catch(()=>{});
    const port=await freePort(),url=`http://127.0.0.1:${port}`;
    const server=spawn(wrapper[0],[...wrapper.slice(1),process.execPath,'src/server.mjs'],{cwd:input.root,env:{...env,PORT:String(port),HOST:'127.0.0.1'},stdio:['ignore','pipe','pipe'],detached:true});
    let log='';server.stdout.on('data',v=>{log+=v;});server.stderr.on('data',v=>{log+=v;});
    let spawnError:Error|null=null;server.on('error',e=>{spawnError=e;});
    const closed=new Promise<void>(accept=>server.once('close',()=>accept()));
    let browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
    const launching=chromium.launch({headless:true,timeout:10_000}).then(launched=>{browser=launched;return launched;});
    launching.catch(()=>{});
    const pageReady=launching.then(async launched=>{const page=await launched.newPage();page.setDefaultTimeout(10_000);return page;});
    pageReady.catch(()=>{});
    const closeBrowser=()=>launching.then(launched=>launched.close(),()=>{});
    const cancel=()=>{void browser?.close();void closeBrowser();try {process.kill(-server.pid!,'SIGKILL');} catch {}};
    input.signal?.addEventListener('abort',cancel,{once:true});
    try {
      input.signal?.throwIfAborted();
      const deadline=Date.now()+10_000;
      while(true) {
        input.signal?.throwIfAborted();
        if(await fetch(url,{signal:signal(500)}).then(r=>r.ok,()=>false)) break;
        if(spawnError || server.exitCode!==null || Date.now()>deadline) throw new Error(`Artifact server did not start: ${spawnError??log}`);
        await new Promise(accept=>setTimeout(accept,20));
      }
      // Run HTTP batch/malformed/mixed API checks, invalid-CLI check, and real browser DOM walk in parallel (GY-4252).
      const apiChecks=Promise.all([
        (async()=>{
          const response=await fetch(`${url}/roots`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jobs:requests}),signal:signal(120_000)});
          const result=await response.json() as any;
          if(!response.ok || JSON.stringify(result.results)!==JSON.stringify(answers)) throw new Error('API/CLI disagree');
        })(),
        ...['{', '{}', '{"jobs":false}'].map(async body=>{
          const response=await fetch(`${url}/roots`,{method:'POST',body,signal:signal(10_000)});
          if(response.status!==400) throw new Error('API accepted malformed envelope');
        }),
        (async()=>{
          const mixed=await fetch(`${url}/roots`,{method:'POST',body:JSON.stringify({jobs:[requests[0],{coefficients:['0'],precisionBits:64},requests.at(-1)]}),signal:signal(120_000)}).then(r=>r.json()) as any;
          if(JSON.stringify(mixed.results?.[0])!==JSON.stringify(answers[0]) || mixed.results?.[1]?.error?.code!=='ZERO_POLYNOMIAL' || JSON.stringify(mixed.results?.[2])!==JSON.stringify(answers.at(-1))) throw new Error('API lost ordered per-job errors');
        })(),
      ]);
      const uiChecks=(async()=>{
        const page=await pageReady;
        input.signal?.throwIfAborted();
        // Real DOM interactions against the delivered server, checked against oracle-certified CLI.
        await page.goto(url);
        await page.locator('#precisionBits').fill('64');
        for(const index of [2,3,5,4]) {
          await page.locator('#coefficients').fill(requests[index].coefficients.join(' '));
          const response=page.waitForResponse(r=>r.url()===`${url}/roots`&&r.request().method()==='POST');
          // A stopped walk closes the page before the response arrives.
          response.catch(()=>{});
          await page.locator('#solve').click();
          await (await response).finished();
          // Let the response handler paint, including clearing a previous result.
          await page.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
          await verifyDisplayedRoots(page.locator('#results'),answers[index].roots);
        }
        await page.locator('#coefficients').fill('0');await page.locator('#solve').click();
        await page.locator('#error').filter({hasText:'ZERO_POLYNOMIAL'}).waitFor();
      })();
      await Promise.all([apiChecks,invalidCheck,uiChecks]);
      return {sha:input.sha,cli:true,api:true,ui:true,cases:requests.length,oracleDigest:input.oracleDigest};
    } finally {input.signal?.removeEventListener('abort',cancel);cancel();await closeBrowser();await closed;}
  })();
  const [oracleOutcome,contractOutcome]=await Promise.allSettled([certified,contract]);
  if(oracleOutcome.status==='rejected') throw oracleOutcome.reason;
  if(contractOutcome.status==='rejected') throw contractOutcome.reason;
  return contractOutcome.value;
}
