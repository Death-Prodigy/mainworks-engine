import { PRODUCT_NAME } from './model/product.js';
import { ChildProcessError, defaultChildRun } from './child-runner.js';
import { chmod, lstat, readFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import { endedRuntimeStates, type RuntimeStates } from './model/sessions.js';
import { temporaryDirectories, underTestRunner } from './runtime-environment.js';
import { runtimeAdapter, runtimeAdapters } from './master/runtimes.js';

export type ApprovalMode = 'auto' | 'prompt';
/**
 * A runtime's no-approval startup contract: `args` are its flags, `equivalents` select the same
 * mode, `settable` may take operator values, `aliases` map short spellings, `permits` checks
 * environment overrides, `config` pins `key=value` flags, `trust` records folder trust before
 * launch, `verify` re-checks it before typing (GY-1306), and `program` names the interactive binary.
 */
export interface LaunchRecipe { program?: string; args: string[]; environment: Record<string, string>; prompts: string; tradeoff: string; trust?: (directory: string, environment: Record<string, string>, args: string[]) => Promise<FolderTrust>; verify?: (trust: FolderTrust) => Promise<void>; equivalents?: string[]; settable?: string[]; aliases?: Record<string, string>; permits?: Record<string, (value: string) => boolean>; config?: { flags: string[]; pins: Record<string, string> } }
/** A permission document that answers nothing with "ask", at any depth: OpenCode's prompting value. */
export function asksNothing(value: string) {
  let document: unknown;
  try { document = JSON.parse(value); } catch { return false; }
  const asks = (node: unknown): boolean => node === 'ask' || (!!node && typeof node === 'object' && Object.values(node).some(asks));
  return !asks(document);
}

/** The no-approval launch recipe of `kind`, from its runtime adapter (master/runtimes.ts). */
export const launchRecipe = (kind: string | null | undefined): LaunchRecipe | undefined => runtimeAdapter(kind)?.recipe;

export interface FolderTrust { file: string; directory: string; written: boolean }
const canonicalPath = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
const ancestors = (path: string) => { const chain = [path]; while (dirname(chain[chain.length - 1]) !== chain[chain.length - 1]) chain.push(dirname(chain[chain.length - 1])); return chain; };
/** Under the test runner only a config inside a temporary directory is touched, never the operator's own. */
const outsideTestTemp = (file: string) => underTestRunner() && !temporaryDirectories().some(temporary => canonicalPath(file).startsWith(`${temporary}${sep}`));

/** Whether a Claude Code launch loads the repository's checked-in settings: it does unless `--setting-sources` leaves `project` out. */
const repositorySettingSources = ['project'] as const;
function loadsRepositorySettings(args: string[]) {
  const named: string[][] = [];
  for (let index = 0; index < args.length; index++) {
    const [flag, inline] = args[index].split(/=(.*)/s);
    if (flag === '--setting-sources') named.push((inline ?? args[index + 1] ?? '').split(',').map(source => source.trim()));
  }
  return !named.length || named.some(sources => sources.some(source => (repositorySettingSources as readonly string[]).includes(source)));
}
/** Whether git ignores `name` in `folder`: false for a tracked or unignored file, and outside a repository. */
const gitIgnores = (folder: string, name: string) => Promise.resolve(defaultChildRun('git', ['check-ignore', '--quiet', '--', name], { cwd: folder })).then(() => true, () => false);
/** The first repository-controlled Claude configuration the folder or an ancestor carries (never the account's own config home), or null. */
export async function repositoryClaudeConfig(folder: string, environment: Record<string, string> = {}) {
  const homes = new Set([resolve(homedir(), '.claude'), environment.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR].filter((home): home is string => !!home).map(canonicalPath));
  for (const path of ancestors(folder)) {
    const candidates = [...(homes.has(canonicalPath(resolve(path, '.claude'))) ? [] : ['.claude/settings.json', '.claude/settings.local.json']), '.mcp.json'];
    for (const name of candidates) if (existsSync(resolve(path, name)) && !(name === '.claude/settings.local.json' && await gitIgnores(path, name))) return resolve(path, name);
  }
  return null;
}

const trustLockStaleMs = 30_000;
async function withConfigLock<T>(file: string, body: () => Promise<T>, waitMs = 10_000): Promise<T> {
  const lock = `${file}.graphyard.lock`, deadline = Date.now() + waitMs;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  for (;;) {
    try { await mkdir(lock, { mode: 0o700 }); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const held = await stat(lock).then(entry => Date.now() - entry.mtimeMs, () => 0);
      if (held > trustLockStaleMs) { await rm(lock, { recursive: true, force: true }); continue; }
      if (Date.now() > deadline) throw new Error(`another launch has held ${lock} for ${Math.round(held / 1000)}s`);
      await new Promise(done => setTimeout(done, 25));
    }
  }
  try { return await body(); } finally { await rm(lock, { recursive: true, force: true }); }
}

const configPath = (environment: Record<string, string>, variable: string, file: string, fallback: () => string) => {
  const home = environment[variable] ?? process.env[variable];
  return home ? resolve(home, file) : fallback();
};
async function readJsonConfig(file: string, refuse: (why: string) => LaunchRefusedError, noun: 'config' | 'settings') {
  const [be, pron] = noun === 'settings' ? ['are', 'them'] : ['is', 'it'];
  let document: Record<string, any> = {};
  try { document = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw refuse(`its ${noun} ${file} could not be read as JSON (${error instanceof Error ? error.message : String(error)}); fix or remove ${pron}, then launch again`);
  }
  if (!document || typeof document !== 'object' || Array.isArray(document)) throw refuse(`its ${noun} ${file} ${be} not a JSON object; fix or remove ${pron}, then launch again`);
  return document;
}
const claudeProjects = (document: unknown): Record<string, any> =>
  document && typeof document === 'object' && !Array.isArray(document) && (document as any).projects && typeof (document as any).projects === 'object' && !Array.isArray((document as any).projects)
    ? (document as any).projects as Record<string, any> : {};
const claudeFolderTrusted = (projects: Record<string, any>, folder: string) =>
  ancestors(folder).some(path => projects[path]?.hasTrustDialogAccepted === true);

/** A TOML table header naming one project: `[projects."PATH"]` or `[projects.'PATH']`, as Codex writes it. */
const codexProjectHeader = /^\s*\[\s*projects\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*\]\s*(?:#.*)?$/;
const tomlTableHeader = /^\s*\[/;
interface CodexProject { path: string; start: number; end: number; trust: string | null }
/** The `[projects."…"]` tables of a Codex config, with each table's line span and trust level. */
export function codexProjects(text: string): CodexProject[] {
  const lines = text.split('\n'), projects: CodexProject[] = [];
  for (let index = 0; index < lines.length; index++) {
    const header = codexProjectHeader.exec(lines[index]);
    if (!header) continue;
    let path = header[2] ?? header[1];
    if (header[1] !== undefined) { try { path = JSON.parse(`"${header[1]}"`); } catch { path = header[1]; } }
    let end = index + 1;
    while (end < lines.length && !tomlTableHeader.test(lines[end])) end++;
    const level = lines.slice(index + 1, end).map(line => /^\s*trust_level\s*=\s*["']([^"']*)["']/.exec(line)?.[1]).find(value => value !== undefined);
    projects.push({ path, start: index, end, trust: level ?? null });
  }
  return projects;
}

/** Codex's workspace-write sandbox protects `.agents` and `.codex` and rejects missing or symlinked entries (GY-1717). */
const codexProtectedPaths = ['.agents', '.codex'] as const;
async function createCodexProtectedPaths(folder: string) {
  if (underTestRunner() && !temporaryDirectories().some(temporary => `${folder}${sep}`.startsWith(`${temporary}${sep}`))) return [];
  if (!(await stat(folder).then(entry => entry.isDirectory(), () => false))) return [];
  const created: string[] = [], linked: string[] = [];
  for (const name of codexProtectedPaths) {
    const path = resolve(folder, name);
    try { if ((await lstat(path)).isSymbolicLink()) linked.push(path); continue; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    try { await mkdir(path); created.push(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  if (linked.length) throw new LaunchRefusedError('codex', `${PRODUCT_NAME} refuses to launch the codex runtime in ${folder}: ${linked.join(' and ')} ${linked.length > 1 ? 'are symlinks' : 'is a symlink'}, which Codex's bubblewrap sandbox rejects as a protected path, so every command in the session would fail in the sandbox; Mainworks leaves it untouched, so remove the symlink, then launch again.`);
  return created;
}

/** A managed session checkout's leaf, by the name install/worktree-root.ts `sessionCheckoutName` gives its directory, under any root. */
const managedCheckout = /[\\/]graphyard-(proof|review|approval)-[a-z0-9][a-z0-9-]{0,39}-[0-9a-f]{7}-[0-9a-f]{8}[\\/]checkout$/;
const removedMainworksWorktree = (entry: unknown) => typeof entry === 'string'
  && (['.graphyard', '.mainworks'].some(name => entry.includes(`${sep}${name}${sep}worktrees${sep}`)) || managedCheckout.test(entry)) && !existsSync(entry);

type TrustKind = 'claude' | 'codex' | 'agy';
type MasterHarnessInput = { harness: string; root: string; cliPath: string; repository: string; baseBranch: string; credentialHome: string };
interface TrustReadState { trusted: boolean; needsWrite: boolean; serialize: () => string }
interface HarnessRuntimeSpec {
  configFile: (environment: Record<string, string>) => string;
  dialog: string;
  ref: string;
  dirLabel: string;
  recordField?: string;
  beforeTrust?: (folder: string) => Promise<void>;
  beforeWrite?: (file: string, folder: string, environment: Record<string, string>, args: string[], refuse: (why: string) => LaunchRefusedError) => Promise<void>;
  read: (file: string, folder: string, refuse: (why: string) => LaunchRefusedError) => Promise<TrustReadState>;
  verifyRead?: (file: string, directory: string) => Promise<boolean>;
  permissionPlan?: (input: MasterHarnessInput, note: string) => HarnessPlan;
}

/**
 * Per-runtime folder-trust, verification and permission-plan contracts for Claude Code, Codex and
 * Antigravity CLI (GY-184, GY-1152, GY-1183, GY-1194, GY-1306). All three share one locked
 * read-modify-write and read-back loop (`trustFolder`) and one pre-start check (`verifyTrust`).
 */
const harnessRuntimes: Record<TrustKind, HarnessRuntimeSpec> = {
  claude: {
    configFile: env => configPath(env, 'CLAUDE_CONFIG_DIR', '.claude.json', () => resolve(homedir(), '.claude.json')),
    dialog: "Claude Code's folder-trust dialog",
    ref: 'that config',
    dirLabel: "the config's directory",
    recordField: 'hasTrustDialogAccepted',
    beforeWrite: async (file, folder, environment, args, refuse) => {
      const carried = loadsRepositorySettings(args) ? await repositoryClaudeConfig(folder, environment) : null;
      if (carried) throw refuse(`the folder is not trusted in ${file}, and it carries the repository's own Claude configuration ${carried}, which this launch loads (no --setting-sources that leaves out ${repositorySettingSources.join(', ')}) and recording the folder as trusted would let run under the session's credentials. Launch it with --setting-sources user, or trust the folder once as the operator by starting Claude Code there`);
    },
    read: async (file, folder, refuse) => {
      const document = await readJsonConfig(file, refuse, 'config');
      const projects = claudeProjects(document), trusted = claudeFolderTrusted(projects, folder);
      return { trusted, needsWrite: !trusted, serialize: () => `${JSON.stringify({ ...document, projects: { ...projects, [folder]: { ...projects[folder], hasTrustDialogAccepted: true } } }, null, 2)}\n` };
    },
    verifyRead: async (file, directory) => {
      try { return claudeFolderTrusted(claudeProjects(JSON.parse(await readFile(file, 'utf8'))), directory); }
      catch (error) { throw new LaunchRefusedError('claude', `${PRODUCT_NAME} refuses to start the claude runtime in ${directory}: its account config ${file} could not be read back before the session started (${error instanceof Error ? error.message : String(error)}), so the session could stop at Claude Code's folder-trust dialog for a human.`); }
    },
    permissionPlan: (input, note) => {
      const cli = `node ${input.cliPath}`;
      const allow: HarnessRule[] = [
        { rule: `Bash(${cli} lead:*)`, why: 'Run the lead\'s own commands: status, dispatch, review, reviewer, harness, run, merge, and guide.' },
        { rule: `Bash(${cli} lead review:*)`, why: 'The reviewer launcher. Listed on its own because the classifier reads launching a second agent as a permission grant; the launched reviewer holds a read-only, hour-long App token and no Mainworks credential.' },
        { rule: `Bash(${cli} master:*)`, why: 'Run the master\'s own coordinator commands: status, dispatch, review, reviewer, harness, run, merge, and guide.' },
        { rule: `Bash(${cli} master review:*)`, why: 'The reviewer launcher. Listed on its own because the classifier reads launching a second agent as a permission grant; the launched reviewer holds a read-only, hour-long App token and no Mainworks credential.' },
        { rule: `Bash(${cli} status:*)`, why: 'Read control-plane and work-item status without an operator keypress.' },
        { rule: `Bash(${cli} diagnose:*)`, why: 'Explain a refusing gate for an item the master is routing.' },
        { rule: `Bash(${cli} events:*)`, why: 'Read the immutable history the master reports from.' },
        { rule: `Bash(${cli} list)`, why: 'List every open work item when reporting the board to the operator.' },
        { rule: `Bash(${cli} next)`, why: 'List claimable work before dispatch.' },
        { rule: 'Bash(herdr:*)', why: 'Observe and control the sessions the master launched; Herdr never changes Mainworks ownership.' },
        { rule: 'Bash(gh pr view:*)', why: 'Read the pull request behind a candidate.' },
        { rule: 'Bash(gh pr list:*)', why: 'Find the pull request for an item.' },
        { rule: 'Bash(gh pr diff:*)', why: 'Read the candidate diff while routing or triaging a review.' },
        { rule: 'Bash(gh pr checks:*)', why: 'Read CI results for a candidate.' },
        { rule: 'Bash(gh api user)', why: 'Name the GitHub identity an audit entry attributes an administration action to.' },
        { rule: 'Bash(gh api apps/*)', why: 'Read the permissions a public App record requests, to verify an App permission update.' },
        { rule: 'Bash(jq:*)', why: 'Filter the JSON that the commands above print, without leaving the session.' },
        { rule: 'Read(./.graphyard/master-actions/**)', why: 'Read the master\'s administration records, the promotion audit included.' },
        { rule: 'Write(./.graphyard/profiles/**)', why: 'Write the worker and reviewer profile files the master installs with master worker add and master reviewer add.' },
        { rule: 'Edit(./.graphyard/profiles/**)', why: 'Revise those profile files; they contain no credential, only a path to one.' },
      ];
      const deny: HarnessRule[] = [
        { rule: 'Bash(gh pr merge:*)', why: 'GitHub merges a candidate whose build, review and required checks pass on its head; no agent merges by hand.' },
        { rule: 'Bash(gh pr review:*)', why: 'The master never posts a review verdict; independent review is launched, never performed.' },
        // Scoped to the endpoints that merge, not the word (GY-1217).
        { rule: 'Bash(gh api *pulls/*/merge*)', why: 'A raw pull-request merge call (PUT repos/R/pulls/N/merge) is an administrative merge bypass.' },
        { rule: 'Bash(gh api *repos/*/merges*)', why: 'A raw branch-merge call (POST repos/R/merges) moves a branch outside the guarded merge.' },
        { rule: 'Bash(gh api *merge-upstream*)', why: 'Merging an upstream branch into a fork branch (POST repos/R/merge-upstream) moves a branch outside the guarded merge.' },
        { rule: 'Bash(gh api *pulls/*/reviews*)', why: 'Posting or dismissing a pull-request review through the API is the same verdict the master must never give.' },
        { rule: 'Bash(gh api *access_tokens*)', why: 'Minting an installation token is minting a credential; the master uses credentials only through the CLI.' },
        { rule: 'Bash(gh api graphql*mutation*)', why: 'GraphQL mutations merge (mergePullRequest, mergeBranch), enqueue into the merge queue (enqueuePullRequest), enable auto-merge (enablePullRequestAutoMerge), approve (addPullRequestReview) and rewrite rulesets; every write needs the mutation keyword, so GraphQL reads stay open and the audited-thread wrapper above is the only GraphQL write.' },
        { rule: 'Bash(gh api graphql*=@*)', why: 'A query read from a file or stdin (-F query=@FILE) hides whether it is a mutation from the rule above.' },
        { rule: 'Bash(gh api graphql*--input*)', why: 'A request body read from a file (--input FILE) hides whether it is a mutation from the rule above.' },
        { rule: 'Bash(gh api *DELETE*)', why: 'Deleting protection, a check, or an installation is never reconciliation, wherever the method flag sits in the command.' },
        { rule: 'Bash(gh api *PUT*)', why: 'Replacing whole branch protection could drop the App-bound check, and adding a repository to an installation is a grant; only subresource PATCHes and the recorded browser flows change those, wherever the method flag sits in the command.' },
        { rule: 'Bash(gh api *POST*)', why: 'The master creates nothing through the API: no review, comment, check run, or installation.' },
        { rule: 'Bash(agent-browser *)', why: 'The operator\'s browser profile is their identity: its cookies, state, restore, and auth-vault commands would export the operator\'s login, and no Mainworks flow drives it.' },
        { rule: 'Bash(git push:*)', why: 'The master implements nothing and pushes nothing.' },
        { rule: `Read(//${input.credentialHome}/**)`, why: 'Coordinator, worker, and reviewer credentials live here; the master uses them through the CLI and never reads their bytes.' },
        ...(['.graphyard', '.mainworks'] as const).flatMap(dir => [
          { rule: `Read(./${dir}/connection.json)`, why: 'Holds an individual Mainworks credential.' },
          { rule: `Read(./${dir}/credentials.json)`, why: 'Holds local principal credentials.' },
          { rule: `Read(./${dir}/github-app.json)`, why: 'Holds the control-plane App private key.' },
        ]),
        { rule: 'Read(**/*.pem)', why: 'App private keys are never read into a session transcript.' },
        { rule: 'Read(**/*.token)', why: 'Token files are never read into a session transcript.' },
        { rule: 'Bash(cat:*)', why: 'Reading files goes through the Read tool, where the credential rules above apply.' },
      ];
      return { harness: 'claude', file: '.claude/settings.local.json', allow, deny, manual: null, note, retired: retiredMasterRules };
    },
  },
  codex: {
    configFile: env => configPath(env, 'CODEX_HOME', 'config.toml', () => resolve(env.HOME ?? homedir(), '.codex', 'config.toml')),
    dialog: 'Codex\'s "Trust this folder?" dialog',
    ref: 'that config',
    dirLabel: "the config's directory",
    recordField: 'trust_level',
    beforeTrust: async folder => {
      try { await createCodexProtectedPaths(folder); }
      catch (error) { if (error instanceof LaunchRefusedError) throw error; throw new LaunchRefusedError('codex', `${PRODUCT_NAME} refuses to launch the codex runtime in ${folder}: its sandbox-protected ${codexProtectedPaths.join(' and ')} could not be created (${error instanceof Error ? error.message : String(error)}), so every command in the session would fail in the sandbox.`); }
    },
    read: async (file, folder, refuse) => {
      let text = '';
      try { text = await readFile(file, 'utf8'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw refuse(`its config ${file} could not be read (${error instanceof Error ? error.message : String(error)}); fix or remove it, then launch again`); }
      const projects = codexProjects(text), own = projects.find(project => project.path === folder);
      if (own && own.trust !== null && own.trust !== 'trusted') throw refuse(`its config ${file} records the folder with trust_level "${own.trust}", which the operator set and Mainworks does not override`);
      if (!own && text.includes(JSON.stringify(folder))) throw refuse(`its config ${file} names the folder other than as a [projects."…"] table, which Mainworks does not rewrite; record it as [projects.${JSON.stringify(folder)}] trust_level = "trusted"`);
      const stale = projects.filter(project => removedMainworksWorktree(project.path)), trusted = own?.trust === 'trusted';
      return {
        trusted, needsWrite: !trusted || stale.length > 0,
        serialize: () => {
          const drop = new Set(stale.flatMap(project => Array.from({ length: project.end - project.start }, (_, offset) => project.start + offset)));
          const kept = text.split('\n').flatMap((line, index) => drop.has(index) ? [] : own && !trusted && index === own.start ? [line, 'trust_level = "trusted"'] : [line]).join('\n');
          return own ? kept : `${kept.replace(/\n*$/, '')}${kept.trim() ? '\n\n' : ''}[projects.${JSON.stringify(folder)}]\ntrust_level = "trusted"\n`;
        },
      };
    },
    verifyRead: async (file, directory) => {
      let text = '';
      try { text = await readFile(file, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      return codexProjects(text).some(project => project.path === directory && project.trust === 'trusted');
    },
    permissionPlan: (input, note) => ({
      harness: 'codex', file: null, allow: [], deny: [], note,
      manual: `# Add to $CODEX_HOME/config.toml (default ~/.codex/config.toml)\n[projects.${JSON.stringify(input.root)}]\ntrust_level = "trusted"\n`,
    }),
  },
  agy: {
    configFile: env => configPath(env, 'AGY_CONFIG_DIR', 'settings.json', () => resolve(env.HOME ?? homedir(), '.gemini', 'antigravity-cli', 'settings.json')),
    dialog: "Antigravity's workspace-trust prompt",
    ref: 'those settings',
    dirLabel: "the settings' directory",
    read: async (file, folder, refuse) => {
      const document = await readJsonConfig(file, refuse, 'settings');
      const workspaces: unknown[] = Array.isArray(document.trustedWorkspaces) ? document.trustedWorkspaces : [];
      const kept = workspaces.filter(entry => !removedMainworksWorktree(entry)), trusted = workspaces.includes(folder);
      return { trusted, needsWrite: !trusted || kept.length < workspaces.length, serialize: () => `${JSON.stringify({ ...document, trustedWorkspaces: trusted ? kept : [...kept, folder] }, null, 2)}\n` };
    },
  },
};

async function trustFolder(kind: TrustKind, directory: string, environment: Record<string, string> = {}, args: string[] = []): Promise<FolderTrust> {
  const spec = harnessRuntimes[kind], file = spec.configFile(environment), folder = canonicalPath(directory);
  if (spec.beforeTrust) await spec.beforeTrust(folder);
  if (outsideTestTemp(file)) return { file, directory: folder, written: false };
  const refuse = (why: string) => new LaunchRefusedError(kind, `${PRODUCT_NAME} refuses to launch the ${kind} runtime in ${folder}: ${why}, so the session would stop at ${spec.dialog} for a human.`);
  const current = await spec.read(file, folder, refuse);
  if (!current.needsWrite) return { file, directory: folder, written: false };
  if (!current.trusted && spec.beforeWrite) await spec.beforeWrite(file, folder, environment, args, refuse);
  for (let attempt = 1; ; attempt++) {
    try {
      const recorded = await withConfigLock(file, async () => {
        const state = await spec.read(file, folder, refuse);
        if (!state.needsWrite) return false;
        const staged = `${file}.graphyard-${randomUUID()}`;
        await writeFile(staged, state.serialize(), { mode: 0o600 });
        await rename(staged, file);
        return !state.trusted;
      });
      if ((await spec.read(file, folder, refuse)).trusted) return { file, directory: folder, written: recorded };
      if (attempt >= 3) throw refuse(`the folder's trust record in ${file} was overwritten ${attempt} times by another writer of ${spec.ref}`);
    } catch (error) {
      if (error instanceof LaunchRefusedError) throw error;
      throw refuse(`the folder could not be recorded as trusted in ${file} (${error instanceof Error ? error.message : String(error)}); fix ${spec.dirLabel}, then launch again`);
    }
  }
}

async function verifyTrust(kind: 'claude' | 'codex', trust: FolderTrust) {
  if (outsideTestTemp(trust.file)) return;
  const spec = harnessRuntimes[kind];
  if (!await spec.verifyRead!(trust.file, trust.directory)) {
    throw new LaunchRefusedError(kind, `${PRODUCT_NAME} refuses to start the ${kind} runtime in ${trust.directory}: the folder's ${spec.recordField} record in its account config ${trust.file} was dropped by a concurrent rewrite of that config before the session started, so the session would stop at ${spec.dialog} for a human; the launch is tried again.`);
  }
}

export function trustClaudeFolder(directory: string, environment: Record<string, string> = {}, args: string[] = []) { return trustFolder('claude', directory, environment, args); }
export function verifyClaudeTrust(trust: FolderTrust) { return verifyTrust('claude', trust); }
export function trustCodexFolder(directory: string, environment: Record<string, string> = {}) { return trustFolder('codex', directory, environment); }
export function verifyCodexTrust(trust: FolderTrust) { return verifyTrust('codex', trust); }
export function agyConfigFile(environment: Record<string, string> = {}) { return harnessRuntimes.agy.configFile(environment); }
export function trustAgyFolder(directory: string, environment: Record<string, string> = {}) { return trustFolder('agy', directory, environment); }

/** One Claude launch the checkout's folder trust would refuse, as setup and the loop name it (GY-3225). */
export interface CheckoutTrustRefusal { folder: string; carried: string; role: string; account: string; home: string | null; file: string }
/** The registry as the checkout-trust check reads it: the document's runtimes, accounts and roles. */
export interface CheckoutTrustFleet {
  runtimes: readonly { name: string; launch: { kind: string; args: readonly string[] } }[];
  accounts: readonly { name: string; runtime: string; credential: { host: string; home: string | null } }[];
  roles: readonly { name: string; accounts: readonly string[]; policy?: { args?: readonly string[] } }[];
}
const sessionRoles = new Set(['worker', 'reviewer', 'producer']);
async function checkoutSessionSources(checkout: string) {
  for (const name of ['.claude/settings.json', '.claude/settings.local.json']) if (existsSync(resolve(checkout, name))) return true;
  return !!await repositoryClaudeConfig(checkout);
}

/** GY-3225: registered Claude launches in `checkout` that `trustClaudeFolder` would refuse on `host`. */
export async function checkoutTrustRefusals(checkout: string, fleet: CheckoutTrustFleet | null | undefined, host: string | null): Promise<CheckoutTrustRefusal[]> {
  const folder = canonicalPath(checkout), carried = await repositoryClaudeConfig(folder);
  if (!carried || !fleet) return [];
  const sessionSources = await checkoutSessionSources(folder), refused: CheckoutTrustRefusal[] = [];
  for (const role of fleet.roles) {
    for (const name of role.accounts) {
      const account = fleet.accounts.find(entry => entry.name === name);
      if (!account || account.credential.host !== host) continue;
      const runtime = fleet.runtimes.find(entry => entry.name === account.runtime);
      if (!runtime || runtime.launch.kind !== 'claude') continue;
      const args = [...runtime.launch.args, ...(role.policy?.args ?? []), ...(sessionRoles.has(role.name) && sessionSources ? ['--setting-sources', 'user'] : [])];
      if (!loadsRepositorySettings(args)) continue;
      const home = account.credential.home, file = harnessRuntimes.claude.configFile(home ? { CLAUDE_CONFIG_DIR: home } : {});
      const projects = await readFile(file, 'utf8').then(text => claudeProjects(JSON.parse(text)), () => ({}));
      if (claudeFolderTrusted(projects, folder)) continue;
      refused.push({ folder, carried, role: role.name, account: name, home, file });
    }
  }
  return refused;
}

/** GY-3225: one-line attention summary naming each untrusted account home and both remedies. */
export function checkoutTrustLine(refusals: readonly CheckoutTrustRefusal[]): string {
  if (!refusals.length) return '';
  const trust = [...new Set(refusals.map(entry => entry.home))].map(home => home ? `CLAUDE_CONFIG_DIR=${home} claude` : 'claude').join(' and ');
  const sources = [...new Set(refusals.map(entry => entry.role))].map(role =>
    `mainworks master registry role set ${role} ${[...new Set(refusals.filter(entry => entry.role === role).map(entry => entry.account))].join(',')} --arg=--setting-sources --arg=user --reason "launch without the repository's own Claude settings"`).join('; ');
  return `${refusals[0].folder} carries its own Claude configuration (${refusals[0].carried}), which these registered Claude accounts do not trust: ${refusals.map(entry => `${entry.role}/${entry.account} (${entry.home ?? 'its default config'})`).join(', ')}. ${PRODUCT_NAME} never records that trust itself. Either trust the folder once as the operator — run ${trust} in the checkout and accept the prompt, once per account — or launch those roles without the repository's project settings: ${sources}`;
}

export class LaunchRefusedError extends Error { constructor(readonly kind: string, message?: string) {
  super(message ?? `${PRODUCT_NAME} refuses to launch the ${kind} runtime: it has no non-interactive launch contract for ${kind} (no-approval flags and a first request on its command line), so the session would stop at its own approval or trust prompt or never receive its instruction. Choose a runtime with a launch recipe (${runtimeAdapters().filter(adapter => adapter.recipe).map(adapter => adapter.kind).join(', ')}) for this profile or registry role.`);
} }
export const requestPlaceholder = '{request}';
export interface RegisteredLaunch { args: string[]; headlessArgs?: string[]; environment?: Record<string, string>; homeVariable?: string | null }
const registryContractRefusal = (kind: string) => `${PRODUCT_NAME} refuses to launch the ${kind} runtime: its agent-registry launch contract registers no arguments or environment, so nothing suppresses its own approval or trust prompts and the session would wait for a human. Register the flags that start ${kind} without approvals with mainworks master registry runtime set NAME --kind ${kind} --arg=FLAG --reason REASON.`;
export function assertLaunchable(kind: string, registered: RegisteredLaunch | null = null) {
  if (launchRecipe(kind)) return;
  if (!registered) throw new LaunchRefusedError(kind);
  if (!registered.args.some(argument => argument !== requestPlaceholder) && !Object.keys(registered.environment ?? {}).length) throw new LaunchRefusedError(kind, registryContractRefusal(kind));
}
const approvalOptOutRefusal = (kind: string) => `${PRODUCT_NAME} refuses to launch the ${kind} runtime with approvals "prompt": the session would wait at its own approval prompts for a human in the session tab, and every launched session must run without asking. Set "approvals": "auto" on this profile.`;
export function assertNoApprovalOptOut(kind: string, approvals: ApprovalMode = 'auto') {
  if (approvals === 'prompt') throw new LaunchRefusedError(kind, approvalOptOutRefusal(kind));
}

/** What each runtime's own session listing calls a session that has ended. */
export const runtimeEndedStates: RuntimeStates = runtime => runtimeAdapter(runtime)?.endedStates ?? endedRuntimeStates;

/** The runtime's no-approval mode merged into a profile's own arguments and environment (GY-184). */
export function launchPlan(kind: string | undefined, approvals: ApprovalMode = 'auto', agentArgs: string[] = [], environment: Record<string, string> = {}) {
  const recipe = launchRecipe(kind);
  const base = { approvals, args: [...agentArgs], environment: {} as Record<string, string>, applied: false, refusal: null as string | null, prompts: recipe?.prompts ?? null, tradeoff: recipe?.tradeoff ?? null };
  if (!recipe) return { ...base, reason: kind ? `Mainworks has no non-interactive launch contract for ${kind}; a session of it is refused at launch rather than left at its own approval prompt` : 'A launched session requires an agent kind' };
  if (approvals === 'prompt') return { ...base, reason: approvalOptOutRefusal(kind!), refusal: approvalOptOutRefusal(kind!) };
  const refuse = (setting: string) => { const refusal = `${PRODUCT_NAME} refuses to launch the ${kind} runtime with ${setting}: that setting leaves the session able to stop at its own approval prompts for a human, and every launched session must run without asking. Remove it from the profile, or set the value Mainworks's ${kind} recipe uses.`; return { ...base, reason: refusal, refusal }; };
  const valuesOf = (flag: string) => {
    const values: string[] = [];
    for (let index = 0; index < agentArgs.length; index++) {
      const [name, inline] = agentArgs[index].split(/=(.*)/s);
      if ((recipe.aliases?.[name] ?? name) === flag) values.push(inline ?? agentArgs[index + 1] ?? '');
    }
    return values;
  };
  const added: string[] = [];
  for (let index = 0; index < recipe.args.length; index++) {
    const flag = recipe.args[index], value = recipe.args[index + 1] !== undefined && !recipe.args[index + 1].startsWith('-') ? recipe.args[++index] : null;
    const present = value === null ? agentArgs.includes(flag) : valuesOf(flag).length > 0;
    if (!present) { added.push(flag, ...(value === null ? [] : [value])); continue; }
    const contrary = value === null || recipe.settable?.includes(flag) ? undefined : valuesOf(flag).find(given => given !== value);
    if (contrary !== undefined) return refuse(`${flag} ${contrary}`);
  }
  for (const flag of recipe.config?.flags ?? []) for (const setting of valuesOf(flag)) {
    const [key, given] = setting.split(/=(.*)/s).map(part => part?.trim().replace(/^(["'])(.*)\1$/s, '$2'));
    if (key in (recipe.config?.pins ?? {}) && given !== recipe.config!.pins[key]) return refuse(`${flag} ${setting}`);
  }
  const variables: Record<string, string> = {};
  for (const [name, value] of Object.entries(recipe.environment)) {
    if (!(name in environment)) { variables[name] = value; continue; }
    if (environment[name] !== value && !recipe.permits?.[name]?.(environment[name])) return refuse(`${name}=${environment[name]}`);
  }
  if (recipe.equivalents?.some(flag => agentArgs.includes(flag))) return { ...base, applied: true, reason: 'This profile already selects the runtime\'s no-approval mode; Mainworks added nothing' };
  const addedNothing = !added.length && Object.keys(variables).length === 0 && (recipe.args.length > 0 || Object.keys(recipe.environment).length > 0);
  return { ...base, args: [...added, ...agentArgs], environment: variables, applied: true, reason: addedNothing ? 'This profile already configures the runtime approval flags with no-approval values; Mainworks added nothing' : null };
}

export interface HarnessRule { rule: string; why: string }
export interface HarnessPlan { harness: string; file: string | null; allow: HarnessRule[]; deny: HarnessRule[]; manual: string | null; note: string; retired?: string[] }

/** How Claude Code judges one shell command against a Bash rule (`*` glob, trailing ` *` or `:*` prefix). */
export function bashRuleMatches(rule: string, command: string) {
  const body = /^Bash\((.*)\)$/s.exec(rule)?.[1];
  if (body === undefined || claudeRuleProblem(rule)) return false;
  const text = command.trim().replace(/\s+/g, ' ');
  const prefix = body.endsWith(':*') || body.endsWith(' *') ? body.slice(0, -2) : null;
  const glob = (pattern: string) => new RegExp(`^${pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's');
  return prefix !== null ? glob(prefix).test(text) || glob(`${prefix} *`).test(text) : glob(body).test(text);
}

/** Built-in tools Claude Code accepts in permission rules (removed MultiEdit and legacy Task are excluded; GY-4056). */
export const claudeKnownTools = ['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Agent'] as const;
const claudeKnownToolSet = new Set<string>(claudeKnownTools);

/** Why Claude Code would skip a rule (triggering a blocking Settings Warning dialog), or null when valid. */
export function claudeRuleProblem(rule: string): string | null {
  const tool = /^([A-Za-z][A-Za-z0-9_]*)(?:\(.*\))?$/s.exec(rule)?.[1];
  if (tool && !tool.startsWith('mcp__') && !claudeKnownToolSet.has(tool)) return `${rule}: unknown Claude Code tool ${tool}`;
  const body = /^Bash\((.*)\)$/s.exec(rule)?.[1];
  if (body === undefined) return null;
  const marker = body.indexOf(':*');
  if (marker >= 0 && marker !== body.length - 2) return `${rule}: the :* pattern must be at the end`;
  if (marker === 0) return `${rule}: prefix cannot be empty before :*`;
  return null;
}

const masterPlanNote = 'These rules remove operator keypresses from the master\'s own routine commands, including the audited review-thread resolution the auto-mode classifier otherwise refuses as a permission grant, CI bypass, or self-modification. They grant no merge path and no credential read; the enforced merge boundary stays the control plane\'s guarded merge, whose deploy key is the only push.';

/** Master harness permission/trust plan driven from `harnessRuntimes`. */
export function masterHarnessPlan(input: MasterHarnessInput): HarnessPlan {
  const plan = (harnessRuntimes as Partial<Record<string, HarnessRuntimeSpec>>)[input.harness]?.permissionPlan;
  if (plan) return plan(input, masterPlanNote);
  return { harness: input.harness, file: null, allow: [], deny: [], manual: null,
    note: `Mainworks generates harness permissions for Claude Code and trust configuration for Codex; ${input.harness} has no generated rules, so its own approval configuration applies.` };
}
/** Rules an earlier Mainworks wrote into the master's settings and no longer generates (GY-1217). */
export const retiredMasterRules = ['Bash(gh api *merge*)', 'Bash(gh api graphql*)'];

async function ignoredByGit(root: string, path: string) {
  try { await defaultChildRun('git', ['check-ignore', '--quiet', '--', path], { cwd: root }); return true; }
  catch (error) { if (error instanceof ChildProcessError && error.status === 1) return false; throw new Error('Cannot verify that Git ignores the generated harness settings'); }
}
async function assertIgnored(root: string, path: string) {
  if (await ignoredByGit(root, path)) return;
  const file = resolve(root, '.gitignore');
  let existing = ''; try { existing = await readFile(file, 'utf8'); } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  await writeFile(file, `${existing}${existing.endsWith('\n') || !existing ? '' : '\n'}${path}\n`);
  if (!await ignoredByGit(root, path)) throw new Error(`Machine-specific harness settings must be ignored by Git; add ${path} to .gitignore`);
}

const missing = (rules: HarnessRule[], present: unknown) => rules.filter(entry => !(Array.isArray(present) ? present : []).includes(entry.rule));
const harnessFile = (root: string, plan: HarnessPlan & { file: string }) => {
  const file = resolve(root, plan.file);
  if (isAbsolute(plan.file) || !file.startsWith(`${resolve(root)}/`)) throw new Error('Harness settings must stay inside the managed repository');
  return file;
};
const harnessPermissions = (settings: any) => settings.permissions && typeof settings.permissions === 'object' && !Array.isArray(settings.permissions) ? settings.permissions : {};
const staleRules = (plan: HarnessPlan, permissions: any) => (['allow', 'deny'] as const).flatMap(list =>
  (Array.isArray(permissions[list]) ? permissions[list] as unknown[] : []).filter((rule): rule is string => typeof rule === 'string' && !!plan.retired?.includes(rule)).map(rule => ({ list, rule })));

export async function writeHarnessPermissions(root: string, plan: HarnessPlan, apply = false) {
  if (!plan.file) return { harness: plan.harness, file: null, applied: false, added: [], removed: [], manual: plan.manual, note: plan.note };
  const file = harnessFile(root, plan as HarnessPlan & { file: string });
  let settings: any = {};
  try {
    const info = await lstat(file);
    if (!info.isFile()) throw new Error('Refusing to replace non-regular harness settings');
    settings = JSON.parse(await readFile(file, 'utf8'));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Existing harness settings are not a JSON object; resolve them before generating rules');
  } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  const permissions = harnessPermissions(settings);
  const addedAllow = missing(plan.allow, permissions.allow), addedDeny = missing(plan.deny, permissions.deny);
  const added = [...addedAllow.map(entry => ({ list: 'allow' as const, ...entry })), ...addedDeny.map(entry => ({ list: 'deny' as const, ...entry }))];
  const removed = staleRules(plan, permissions);
  if (!apply) return { harness: plan.harness, file: plan.file, applied: false, added, removed, manual: plan.manual, note: plan.note };
  const kept = (list: unknown) => (Array.isArray(list) ? list : []).filter(rule => !plan.retired?.includes(rule));
  const next = { ...settings, permissions: { ...permissions, allow: [...kept(permissions.allow), ...addedAllow.map(entry => entry.rule)], deny: [...kept(permissions.deny), ...addedDeny.map(entry => entry.rule)] } };
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await assertIgnored(root, plan.file);
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temporary, file); await chmod(file, 0o600);
  return { harness: plan.harness, file: plan.file, applied: true, added, removed, manual: plan.manual, note: plan.note };
}
