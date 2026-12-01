// Concern: the authenticated master session every `mainworks master` subcommand after init runs in.
import { sessionName } from '../../session-name.js';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assertMasterBinding } from '../../master/profiles.js';
import { loadMasterConfig } from '../../master/config.js';
import { mergeProtocolSkew } from '../../master/status.js';
import { readCredentialFile } from '../../private-file.js';
import { cliCommit } from '../../protocol-version.js';
import { executorHostHeader } from '../../model/registry.js';
import type { CliContext } from '../context.js';
import { setting } from '../../setting.js';

/** What a subcommand group returns when the id is not one of its own, so the next group is asked. */
export const unhandled = Symbol('unhandled master subcommand');

/** Every master subcommand authenticates with the coordinator credential the master keeps for itself, never the repository connection file. */
export async function openMasterSession(context: CliContext, root: string) {
  const { id, args, print } = context;
  const stored = await loadMasterConfig(root);
  const person = setting('FOR_PERSON');
  const master = person ? { ...stored, forPerson: person, masterAgentName: sessionName(stored.masterAgentName, person) } : stored;
  const masterToken = await readCredentialFile(master.credentialFile);
  const masterApi = async (path: string, credential = masterToken, timeoutMs = 30_000, headers: Record<string, string> = {}) => {
    const response = await fetch(`${master.url}/api/${path}`, { headers: { 'X-Mainworks-Command': `master ${id}`, ...headers, Authorization: `Bearer ${credential}` }, signal: AbortSignal.timeout(timeoutMs) });
    // The status rides on the error so a caller can tell a missing route (404) from a failing one.
    if (!response.ok) { const text = await response.text(); let message = text; try { message = JSON.stringify(JSON.parse(text)); } catch {} throw Object.assign(new Error(message), { status: response.status }); }
    return response.json();
  };
  const masterMutation = async (path: string, data: unknown, requestId: string = randomUUID(), credential: string = masterToken) => {
    if (person) {
      const itemPath = /^work\/([^/]+)\//.exec(path);
      if (itemPath && (await masterApi(`work/${itemPath[1]}`)).owner !== person) throw new Error(`This master works only items owned by ${person}`);
      if (path === 'work') {
        const intent = data as { owner?: string | null };
        if (intent.owner !== undefined && intent.owner !== person) throw new Error(`This master creates items owned by ${person}`);
        data = { ...intent, owner: person };
      }
    }
    const response = await fetch(`${master.url}/api/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json', 'Idempotency-Key': requestId }, body: JSON.stringify(data), signal: AbortSignal.timeout(30_000) });
    const result = await response.json(); if (!response.ok) { const error = new Error(JSON.stringify(result)); (error as any).confirmedRefusal = response.status >= 400 && response.status < 500; throw error; } return result;
  };
  // The host is named so the control plane judges fleet placement for this executor.
  // `master status` still reports an unreachable control plane (GY-2966): what the loop recorded about it is on its cursor.
  // GY-3347: `master run` starts against a plane that is down too — the loop waits it out, its
  // cycles failing and retrying while the GY-2966 recovery brings the stack back — instead of
  // exiting on 'fetch failed' for the supervisor to restart every few seconds. The plane itself
  // enforces the credential on every call the loop then makes.
  const coordinator = await masterApi('status', masterToken, 30_000, { [executorHostHeader]: master.hostId }).catch(error => {
    if ((id === 'status' || id === 'run' || id === 'restart') && typeof error?.status !== 'number') return null;
    if ((id === 'status' || id === 'restart') && (error?.status === 502 || error?.status === 503 || error?.status === 504)) return null;
    throw error;
  });
  if (coordinator) assertMasterBinding(master, coordinator);
  // The CLI's own commit, for the version-skew guard.
  const cli = { commit: cliCommit(fileURLToPath(new URL('../../..', import.meta.url))) };
  const assertProtocol = (status: any) => { const skew = mergeProtocolSkew(status, cli); if (skew) throw new Error(skew); };
  return { context, id, args, print, root, master, masterToken, masterApi, masterMutation, coordinator, cli, assertProtocol };
}
export type MasterSession = Awaited<ReturnType<typeof openMasterSession>>;
