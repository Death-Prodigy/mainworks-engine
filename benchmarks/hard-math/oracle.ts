import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createInterface, type Interface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { command } from './process.js';
import type { Request } from './generator.js';
export const oracleSource=fileURLToPath(new URL('./oracle/verify.py',import.meta.url));
export const digest=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
export type OracleInput={request:Request;output?:unknown;reference?:boolean};
export interface OracleSession {
  call(values:OracleInput[],signal?:AbortSignal,options?:{failFast?:boolean}):Promise<any[]>;
  close():Promise<void>;
}
/**
 * One persistent frozen verify.py process per run: pays SymPy's import once across baseline,
 * reference generation and artifact checks without altering verify.py (GY-4219).
 */
export function openOracle(python:string,source=oracleSource):OracleSession {
  let child:ChildProcessWithoutNullStreams|null=null;
  let rl:Interface|null=null;
  let lines:AsyncIterator<string>|null=null;
  let stderr='';
  let queue:Promise<unknown>=Promise.resolve();
  const reset=()=>{
    rl?.close();rl=null;lines=null;
    if(child) {try {child.kill('SIGKILL');} catch {} child=null;}
    stderr='';
  };
  const ensure=()=>{
    if(child && child.exitCode===null && !child.killed) return {child,lines:lines!};
    reset();
    child=spawn(python,[source],{stdio:['pipe','pipe','pipe']});
    child.stderr.on('data',chunk=>{stderr+=chunk;});
    rl=createInterface({input:child.stdout,crlfDelay:Infinity});
    lines=rl[Symbol.asyncIterator]();
    return {child,lines};
  };
  const nextLine=(iter:AsyncIterator<string>,signal?:AbortSignal):Promise<IteratorResult<string>>=>{
    if(!signal) return iter.next();
    signal.throwIfAborted();
    return new Promise((resolve,reject)=>{
      const onAbort=()=>{reset();reject(signal.reason??new Error('Oracle aborted'));};
      signal.addEventListener('abort',onAbort,{once:true});
      iter.next().then(
        value=>{signal.removeEventListener('abort',onAbort);resolve(value);},
        error=>{signal.removeEventListener('abort',onAbort);reject(error);},
      );
    });
  };
  const call=(values:OracleInput[],signal?:AbortSignal,options?:{failFast?:boolean}):Promise<any[]>=>{
    const run=async()=>{
      signal?.throwIfAborted();
      const {child:proc,lines:iter}=ensure();
      const results:any[]=[];
      try {
        for(const value of values) {
          signal?.throwIfAborted();
          proc.stdin.write(JSON.stringify(value)+'\n');
          const next=await nextLine(iter,signal);
          if(next.done) throw new Error(`Oracle exited before answering every input: ${stderr.trim()}`);
          const parsed=JSON.parse(next.value);
          results.push(parsed);
          if(options?.failFast && parsed?.pass===false) break;
        }
        return results;
      } catch(error) {
        reset();
        throw error;
      }
    };
    const result=queue.catch(()=>{}).then(run);
    queue=result;
    return result;
  };
  const close=async()=>{
    await queue.catch(()=>{});
    if(!child) return;
    const proc=child;
    child=null;rl?.close();rl=null;lines=null;
    await new Promise<void>(resolve=>{
      const timer=setTimeout(()=>{try {proc.kill('SIGKILL');} catch {} resolve();},2_000);
      proc.once('close',()=>{clearTimeout(timer);resolve();});
      try {proc.stdin.end();} catch {try {proc.kill('SIGKILL');} catch {} clearTimeout(timer);resolve();}
    });
  };
  return {call,close};
}
export async function oracle(python:string, values:OracleInput[], source=oracleSource,signal?:AbortSignal) {
  const result=await command(python,[source],{input:values.map(v=>JSON.stringify(v)).join('\n')+'\n',timeoutMs:120_000,signal});
  const lines=result.stdout.trim().split('\n').map(line=>JSON.parse(line));
  if(lines.length!==values.length) throw new Error('Oracle did not answer every input');
  return lines as any[];
}
export async function oracleDigest(source=oracleSource,signal?:AbortSignal) {
  return digest(Buffer.concat([await readFile(source),await readFile(new URL('./oracle/requirements.txt',import.meta.url))]));
}
