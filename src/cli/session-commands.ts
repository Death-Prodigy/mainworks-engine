import { constants as cryptoConstants, createDecipheriv, createPublicKey, generateKeyPairSync, privateDecrypt, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, link, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Work } from '../model.js';
import { answerableHumanProof } from '../model/human-proof.js';
import { hostDoableAsk, hostDoableRefusal, parkRefusal, type HostDoableAsk, type HumanRequestRow } from '../model/human-request.js';
import { installIdFor } from '../install/types.js';
import { workMutation, type CliCommand } from './registry.js';
import { parkCommand, parkInput } from './park-command.js';
import { setting } from '../setting.js';
import { stateDirectory } from '../install/layout.js';
;

/**
 * The commands a session runs about its own item, rather than about the fleet: the two halves of a human-only wait — the worker parks the item, the
 * human lists what waits and answers it. `master status` reports on them; none of them is a master
 * command, so they live beside it rather than in it.
 */

/**
 * This host's sealing key: an RSA key pair kept under the Mainworks configuration home, mode 0600;
 * the public half is returned. The private key is the authority: the public half is derived from it
 * on every use, and the `.pub` copy beside it is rewritten whenever it differs, so a copy an older
 * version left truncated, or one a lost concurrent first use wrote, never outlives the key it names.
 * Each half is written whole to a scratch name and then moved into place, so a process killed
 * mid-write never leaves a partial key under the real name; a key file left truncated is replaced.
 * `linkKey` is the hard-link primitive, replaceable so a test can stand in for a filesystem without one.
 */
export async function hostSealKey(hostId: string, home?: string, linkKey: typeof link = link) {
  const resolvedHome = home ?? (await import('../install/secrets.js')).configHome();
  const path = join(resolvedHome, 'seal', `${hostId}.pem`);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const publicKey = (await sealPublicHalf(path) ?? await createSealKey(path, linkKey)).trim();
  const stored = await readFile(`${path}.pub`, 'utf8').then(text => text.trim(), () => undefined);
  if (stored !== publicKey) {
    const scratch = `${path}.pub.${randomUUID()}.tmp`;
    await writeFile(scratch, `${publicKey}\n`, { mode: 0o644 });
    await rename(scratch, `${path}.pub`);
  }
  return publicKey;
}

/** The public half of the private key at `path`, or undefined when there is none; a malformed one is removed. */
async function sealPublicHalf(path: string) {
  let pem: string;
  try { pem = await readFile(path, 'utf8'); } catch { return undefined; }
  try { return createPublicKey(pem).export({ type: 'spki', format: 'pem' }) as string; } catch { await rm(path, { force: true }); return undefined; }
}

/**
 * A new private key under `path`, published by a hard link so it appears whole or not at all; a
 * concurrent first use keeps whichever landed first. Where the filesystem has no hard links (some
 * FUSE or network mounts), first uses take turns under a lock and the whole scratch file is renamed
 * into place only when no key has landed (GY-1211).
 */
async function createSealKey(path: string, linkKey: typeof link): Promise<string> {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const scratch = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(scratch, privateKey, { mode: 0o600, flag: 'wx' });
    await chmod(scratch, 0o600);
    await linkKey(scratch, path).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') return;
      if (!noHardLinks.has(error.code ?? '')) throw error;
      await renameUnlessLanded(scratch, path);
    });
  } finally { await rm(scratch, { force: true }); }
  const publicKey = await sealPublicHalf(path);
  if (!publicKey) throw new Error(`The sealing key at ${path} could not be created`);
  return publicKey;
}

/**
 * Rename `scratch` to `path` unless a key is already there, without hard links. A check followed by
 * a rename is not atomic, so first uses take turns under `path.lock`, created exclusively: whoever
 * holds it checks and renames, and the others wait until it is released or a key has landed. A
 * later first use therefore never replaces a key an earlier one already returned. A lock left by a
 * process killed while holding it, older than any publication takes, is never removed while no key
 * has landed: checking its age and then removing it is not atomic, in place or after a rename, and
 * a waiter that judged the old lock could remove the fresh one another waiter just took, leaving
 * two holders (GY-1219). A stale lock is superseded instead: the turn passes to the next name in
 * the chain `path.lock`, `path.lock.1`, …, taken exclusively like the first, so every lock is only
 * ever removed by its own holder. The holder removes the stale locks it passed once a key has
 * landed, when a lock no longer decides anything: every later holder finds the key and keeps it.
 */
async function renameUnlessLanded(scratch: string, path: string) {
  const landed = () => stat(path).then(() => true, () => false);
  const stale: string[] = [];
  for (const deadline = Date.now() + sealLockWaitMs; ;) {
    const lock = `${path}.lock${stale.length ? `.${stale.length}` : ''}`;
    const held = await writeFile(lock, `${process.pid}\n`, { mode: 0o600, flag: 'wx' }).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') return false;
      throw error;
    });
    if (held) {
      try {
        if (!await landed()) await rename(scratch, path);
        for (const passed of stale) await rm(passed, { force: true });
      } finally { await rm(lock, { force: true }); }
      return;
    }
    if (await landed()) return;
    const lockedAt = await stat(lock).then(info => info.mtimeMs, () => undefined);
    if (lockedAt !== undefined && Date.now() - lockedAt > sealLockStaleMs) stale.push(lock);
    else if (Date.now() > deadline) throw new Error(`The sealing key lock ${lock} is still held`);
    else await delay(25);
  }
}
const sealLockStaleMs = 10_000, sealLockWaitMs = 20_000;

/** The `link()` errors of a filesystem that has no hard links. */
const noHardLinks = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

/** Open a value sealed to this host (server/waits.ts `sealToHost`). */
async function unsealOnHost(sealed: string, hostId: string, home?: string) {
  const resolvedHome = home ?? (await import('../install/secrets.js')).configHome();
  const box = JSON.parse(Buffer.from(sealed, 'base64').toString('utf8')) as { key: string; iv: string; tag: string; data: string };
  const key = privateDecrypt({ key: await readFile(join(resolvedHome, 'seal', `${hostId}.pem`), 'utf8'), padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(box.key, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(box.data, 'base64')), decipher.final()]).toString('utf8');
}

/** The worker half of a sealed answer: print the value the human provided, on the host it was sealed to. */
const unsealCommand: CliCommand = {
  name: 'unseal',
  scope: 'work',
  help: ['  unseal GY-N                  Print the value the human provided for the item\'s last', '                                answered request, on the host it was sealed to'],
  async run(context, work) {
    const answered = [...((work as Work).humanRequests ?? [])].reverse().find(request => request.answer?.sealed);
    if (!answered) throw new Error(`${work.key} has no sealed answer`);
    process.stdout.write(`${await unsealOnHost(answered.answer!.sealed!, context.individualHostId())}\n`);
  },
};

/** The human half: list what waits on you, and answer it. The answer is what resumes the item. */
const humanRequestsCommand: CliCommand = {
  name: 'human-requests',
  help: ['  human-requests               List every open human-only request: what is needed, why, how', '                                long it has waited, and the command that answers it'],
  async run({ api, print }) {
    const { now, requests } = await api('human-requests') as { now: string; requests: HumanRequestRow[] };
    return print({ observedAt: now, waiting: requests.length, requests: requests.map(row => ({ work: row.work, title: row.title, decision: row.decision, needed: row.request.needed, reason: row.request.reason, recommendation: row.request.recommendation ?? null, why: row.request.why ?? null,
      requestedBy: row.request.requestedBy, requestedAt: row.request.at, waited: waitedText(row.waitedMs), answer: row.answer.cli, decline: row.answer.decline })) });
  },
};
const answerHumanCommand: CliCommand = {
  name: 'answer',
  scope: 'work',
  help: [
    '  answer GY-N [REQUEST] [--owner-said WORDS] [--decline] ANSWER...',
    '                                Relay the owner’s own words with --owner-said; also answers human proofs.',
    '                                Answer the item\'s open human-only request (operator). The item',
    '                                resumes on its own: the loop dispatches it on its next cycle.',
    '                                --decline keeps it parked with your reason as its blocker',
  ],
  async run(context, work) {
    const args = [...context.args];
    const flag = args.findIndex(arg => arg === '--owner-said' || arg.startsWith('--owner-said='));
    const separate = flag >= 0 && args[flag] === '--owner-said';
    const ownerSaid = flag < 0 ? undefined : separate ? args.splice(flag, 2)[1] : args.splice(flag, 1)[0]!.slice('--owner-said='.length);
    if (flag >= 0 && (!ownerSaid?.trim() || (separate && ownerSaid.startsWith('--')))) throw new Error('--owner-said needs the owner\'s own words');
    const open = (work as Work).humanRequest;
    const proof = (work as Work).humanProofs?.find(entry => answerableHumanProof(work as Work, entry));
    const request = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(args[0] ?? '') ? args.shift()! : open?.id ?? proof?.id;
    if (!request) throw new Error(`${work.key} has no open human-only request`);
    const declined = args.includes('--decline');
    const answer = args.filter(arg => arg !== '--decline').join(' ').trim();
    if (!answer) throw new Error('Use answer GY-N [REQUEST] [--owner-said WORDS] [--decline] ANSWER...');
    const check = (work as Work).humanProofs?.some(entry => entry.id === request);
    return context.print(await workMutation(context, work)(check ? 'human-proof' : 'answer', check
      ? { request, outcome: declined ? 'fail' : 'pass', note: answer, ownerSaid }
      : { request, outcome: declined ? 'declined' : 'provided', answer, ownerSaid }));
  },
};
/**
 * GY-2171: the operator's admin credential this machine's install of ROOT's repository recorded, and
 * the tailnet address `mainworks up` served the dashboard on, if any. The token sits under
 * <install>/tokens/: a local install keeps <install> under the config home with install.json naming
 * the human admin; a self-contained host writes only the tokens, its loop's GRAPHYARD_CONFIG_HOME
 * being <install> itself, and the operator is the planned `<install>-operator`. Null when neither is here.
 */
async function recordedOperator(root: string): Promise<{ token: string; reachableUrl: string | null } | null> {
  const [{ configHome, installDirectory, readInstallRecord, readToken }, { repositoryFromRemote }] = await Promise.all([
    import('../install/secrets.js'), import('../onboarding.js'),
  ]);
  let repository: string | null;
  try { repository = repositoryFromRemote(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })); } catch { return null; }
  if (!repository) return null;
  const installId = installIdFor(repository);
  let token: string | null = null;
  for (const directory of [installDirectory(installId), configHome()]) {
    const admins = (await readInstallRecord(directory).catch(() => null))?.principals.filter(principal => principal.role === 'admin') ?? [];
    const operator = admins.find(principal => principal.sessionKind === 'human')?.id ?? admins[0]?.id ?? `${installId}-operator`;
    if ((token = await readToken(directory, operator).catch(() => null))) break;
  }
  if (!token) return null;
  const up = await readFile(join(stateDirectory(root), 'up.json'), 'utf8').then(JSON.parse, () => null);
  return { token, reachableUrl: typeof up?.tailnetUrl === 'string' && up.tailnetUrl ? up.tailnetUrl : null };
}
/**
 * The human operator's way into the dashboard (GY-738): a one-time link that opens a human
 * session in the browser, so no token is ever pasted into the page. With no credential named, it
 * uses the one the install recorded on this machine and links to the tailnet address when the
 * dashboard is served there (GY-2171); the link is single use and expires in ten minutes.
 */
export const loginCommand: CliCommand = {
  name: 'login',
  help: ['  login                        Print a one-time link that signs the operator into the', '                                dashboard as a human until 180 days unused (the link is single use, 10 minutes)'],
  async run(context) {
    const link = await signInLink(context, true);
    return context.print({ signIn: link.url, principal: link.principal, expiresAt: link.expiresAt, singleUse: true });
  },
};
/** `login`'s one-time link, opened in this machine's default browser; printed instead when no opener runs. */
export const openCommand: CliCommand = {
  name: 'open',
  help: ['  open                         Sign the operator into the dashboard in the default browser', '                                (prints the one-time link when no browser opener runs)'],
  async run(context) {
    const link = await signInLink(context, false);
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const opened = await new Promise<boolean>(resolve => {
      const child = spawn(opener, [link.url], { detached: true, stdio: 'ignore' });
      child.once('spawn', () => { child.unref(); resolve(true); });
      child.once('error', () => resolve(false));
    });
    return context.print(opened ? { opened: true, principal: link.principal } : { opened: false, signIn: link.url, principal: link.principal, expiresAt: link.expiresAt, singleUse: true });
  },
};
/** With no credential named, the install's recorded operator credential stands in for GRAPHYARD_TOKEN (the request helper reads it on first use). */
export async function asRecordedOperator(root: string) {
  const recorded = setting('TOKEN_FILE') || setting('TOKEN') ? null : await recordedOperator(root);
  if (recorded) process.env.GRAPHYARD_TOKEN = recorded.token;
  return recorded;
}
/** A one-time sign-in link minted with the install's recorded operator credential; `remote` links to the tailnet address when the dashboard is served there. */
async function signInLink({ api, base, repositoryRoot }: Parameters<CliCommand['run']>[0], remote: boolean) {
  const recorded = await asRecordedOperator(repositoryRoot());
  const link = await api('sign-in-links', {}) as { code: string; principal: string; expiresAt: string };
  const reachable = remote ? recorded?.reachableUrl ?? servedTailnetUrl(base) : null;
  return { url: `${(reachable ?? base).replace(/\/+$/, '')}/#sign-in=${link.code}`, principal: link.principal, expiresAt: link.expiresAt };
}
/** The address `tailscale serve` maps to `base` — http for a plain-HTTP serve (the kind `up` sets up), else https — or null when tailscale is missing, fails or maps nothing to it. */
function servedTailnetUrl(base: string): string | null {
  const same = (url: string) => url.replace(/\/+$/, '').replace('//localhost', '//127.0.0.1') === base.replace(/\/+$/, '').replace('//localhost', '//127.0.0.1');
  try {
    const config = JSON.parse(execFileSync('tailscale', ['serve', 'status', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }));
    const host = Object.keys(config?.Web ?? {}).find(key => Object.values<any>(config.Web[key]?.Handlers ?? {}).some(handler => typeof handler?.Proxy === 'string' && same(handler.Proxy)));
    if (!host) return null;
    // Web looks the same for both serve kinds: only the sibling TCP map says a port speaks plain HTTP.
    return config.TCP?.[host.slice(host.lastIndexOf(':') + 1)]?.HTTP === true ? `http://${host.replace(/:80$/, '')}` : `https://${host.replace(/:443$/, '')}`;
  } catch { return null; }
}
/** A wait as a person reads it: minutes under an hour, then hours, then days. */
const waitedText = (ms: number) => ms < 3_600_000 ? `${Math.max(1, Math.round(ms / 60_000))}m` : ms < 172_800_000 ? `${Math.round(ms / 3_600_000)}h` : `${Math.round(ms / 86_400_000)}d`;

/** The blocker a refused host-doable park records: the master's owed action, its route and command, and the ask as written. */
const owedMasterAction = (ask: HostDoableAsk, needed: string) =>
  `Owed master action (a park refused as host-doable, GY-1416): ${ask.what}. ${ask.route} — ${ask.command}. Asked as: ${needed}`.slice(0, 2000);
/**
 * `park` with the GY-1416 route: a NEEDED an agent identity on the host can do never parks on the
 * human. The server refuses it too (model/human-request.ts `parkRefusal`); here the same ask is
 * recorded instead as the master's owed action — a blocker naming the route and its command, which
 * ends this attempt like any blocker — and the refusal is printed. Every other park is unchanged.
 */
export const routedParkCommand: CliCommand = {
  ...parkCommand,
  async run(context, work) {
    const { epoch, kind, needed } = parkInput(context.args);
    const ask = hostDoableAsk(needed, kind);
    if (!ask || parkRefusal({ needed, kind }) !== hostDoableRefusal(ask)) return parkCommand.run(context, work);
    const blocker = owedMasterAction(ask, needed);
    await workMutation(context, work)('blocked', { epoch, reason: blocker });
    return context.print({ parked: false, refusal: hostDoableRefusal(ask), owedAction: { owner: 'master', class: ask.class, command: ask.command, blocker } });
  },
};

/** The session commands the CLI registers beside the master's, in the order the help prints them. */
export const sessionCommands: CliCommand[] = [routedParkCommand, humanRequestsCommand, answerHumanCommand, unsealCommand, loginCommand, openCommand];
