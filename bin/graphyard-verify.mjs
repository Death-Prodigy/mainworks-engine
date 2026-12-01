#!/usr/bin/env node
// The host heavy-job wrapper (GY-612, GY-3290): bin/verification/{tsc,npx,npm,pnpm} run this with
// their command's name. A heavy job (`tsc --noEmit`, `npx tsc …`, `npm test`, `npm run build`, …)
// started in a Mainworks session takes a host slot first (src/master/verification-slots.ts); anything
// else runs the real command straight away. The real command is the next one on PATH after the wrappers.
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { builtEntry } from './built-entry.mjs';

// Ten concurrent wrappers otherwise each load the same TypeScript graph. Like the CLI,
// use the build when fresh and keep the source path for an unbuilt or edited checkout.
const built = builtEntry(fileURLToPath(new URL('..', import.meta.url)), 'verify');
const slots = built ? await import(pathToFileURL(built).href)
  : await (await import('tsx/esm/api')).tsImport('../src/master/verification-slots.ts', import.meta.url);
const [command, ...args] = process.argv.slice(2);
const plan = slots.wrappedCommand(command, args);
if (!plan.real) { console.error(`mainworks: ${command} is not on PATH`); process.exit(127); }
const held = plan.heavy ? await slots.sessionVerificationSlot(`${command} ${args.join(' ')}`.trim()) : null;
const env = { ...process.env, PATH: plan.path, ...(held || process.env[slots.heldVariable] ? { [slots.heldVariable]: '1' } : {}) };
const child = spawn(plan.real, args, { stdio: 'inherit', env });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('error', error => { console.error(error.message); held?.release(); process.exit(127); });
child.on('close', (code, signal) => { held?.release(); process.exit(code ?? (signal ? 1 : 0)); });
