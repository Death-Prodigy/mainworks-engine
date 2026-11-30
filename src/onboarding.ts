import { execFileSync } from 'node:child_process';
import { runChild } from './child-runner.js';
import { accessSync, constants as fsConstants } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { z } from 'zod';
import { configHome } from './install/secrets.js';
import { sessionNameField, suffixedSessionName } from './session-name.js';
import { installDirectory, readInstallRecord } from './install/secrets.js';
import { installIdFor } from './install/types.js';
import { applicationProblems, caseIdsOf, detectApplications } from './project-applications.js';
import { defaultCandidateSchedule, generatedWorkflowFiles, localDeliveryDefaults, requiredPullRequestChecks, type DeliveryMode, type DeliveryPolicy, type GateCheck, type MergeGate } from './model/delivery-policy.js';
import { deliveryPolicySchema } from './model-boundary/delivery-policy.js';
import { onboardingBranch, onboardingWorkRequest } from './model/onboarding-work.js';
import { applicationSchema } from './model-boundary/project-applications.js';
import { discoverWorkspaces } from './onboarding-workspaces.js';
import { stateDirectory } from './install/layout.js';

export function repositoryFromRemote(remote: string) {
  const value = remote.trim();
  let path = /^git@github\.com:(.+)$/i.exec(value)?.[1];
  if (!path) {
    try {
      const url = new URL(value); const host = url.hostname.toLowerCase();
      const https = url.protocol === 'https:' && host === 'github.com' && !url.port;
      const ssh = url.protocol === 'ssh:' && url.username === 'git' && !url.password &&
        (host === 'github.com' && ['', '22'].includes(url.port) || host === 'ssh.github.com' && url.port === '443');
      if ((!https && !ssh) || url.search || url.hash) return null;
      path = url.pathname.slice(1);
    } catch { return null; }
  }
  return /^([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(path)?.[1] ?? null;
}
export function assertRepository(repository: string | null, configured: unknown) {
  if (typeof configured !== 'string' || !configured) return;
  if (!repository) throw new Error('Cannot verify this checkout against the configured server repository; configure its GitHub origin first');
  if (repository.toLowerCase() !== configured.toLowerCase()) throw new Error('This checkout and Mainworks server are configured for different repositories');
}
export async function discover(root: string) {
  let repository: string | null = null;
  try { repository = repositoryFromRemote((await runChild('git', ['remote', 'get-url', 'origin'], { cwd: root })).trim()); } catch { /* no remote */ }
  let pkg: any = {};
  try { pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')); } catch { /* non-Node repository */ }
  let workflows: string[] = [];
  try { workflows = (await readdir(resolve(root, '.github/workflows'))).filter(f => /\.ya?ml$/.test(f)); } catch { /* no CI */ }
  // The same detector `init --scan` uses (GY-1412), fed the top-level manifests it reads: the
  // frameworks doctor reports are the ones the proposal records.
  const top = await readdir(root, { withFileTypes: true }).catch(() => []);
  const files = top.filter(entry => entry.isFile()).map(entry => entry.name), contents: Record<string, string> = {};
  for (const name of files) if (scanInteresting.some(pattern => pattern.test(name))) {
    const bytes = await readFile(resolve(root, name)).catch(() => null);
    if (bytes && bytes.length <= scanLimits.bytes) contents[name] = bytes.toString('utf8');
  }
  const frameworks = detectStack({ files, contents }).frameworks;
  return { repository, scripts: Object.keys(pkg.scripts ?? {}), frameworks, workflows,
    proposedChecks: ['test', 'typecheck'].filter(name => pkg.scripts?.[name]),
    lifecycle: ['ready', 'build', 'review', 'test', 'acceptance', 'merge', 'done'] };
}
export async function saveDiscovery(root: string) {
  const discovery = await discover(root);
  const directory = await localDirectory(root);
  await writeFile(resolve(directory, 'project.json'), JSON.stringify(discovery, null, 2), { mode: 0o600 });
  return discovery;
}
export async function localDirectory(root: string) {
  // GY-3711: the checkout's state directory under whichever name its install chose.
  const directory = stateDirectory(root), name = basename(directory);
  const tracked = execFileSync('git', ['ls-files', '--', name], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (tracked.trim()) throw new Error(`${name} contains tracked files; untrack and inspect them before saving credentials`);
  const ignorePath = resolve(root, '.gitignore');
  let ignore = ''; try { ignore = await readFile(ignorePath, 'utf8'); } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  const ignored = (path: string) => {
    try { execFileSync('git', ['check-ignore', '--quiet', '--', path], { cwd: root, stdio: 'ignore' }); return true; }
    catch (error: any) { if (error.status === 1) return false; throw new Error('Cannot verify Git ignores local Mainworks credentials'); }
  };
  // An earlier matching line can be overridden by later negations. Ignore the
  // directory itself so nested rules cannot re-include credentials or temp files.
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!ignored(name)) await writeFile(ignorePath, `${ignore}${ignore.endsWith('\n') || !ignore ? '' : '\n'}${name}/\n`);
  if (!ignored(name) || !ignored(`${name}/connection.json`)) throw new Error('Local Mainworks credentials must be ignored by Git before saving');
  return directory;
}

// --- Drop-in setup: read-only repository scan ---------------------------------

export interface ScanInput { files: string[]; contents: Record<string, string>; truncated?: { seen: number; skipped: number } }

// `.claude` is the Claude runtime's own state in a checkout, never project content: its working
// copies under `.claude/worktrees`, its lock files and its local settings. One checkout held 10,409
// entries beneath it (GY-2007), which alone exhausted the scan's file bound and refused every
// derived setup. Nothing the scan reads (scanInteresting) can live there, so skipping the whole
// directory keeps discovery bounded without hiding any input it could use.
const scanExcluded = new Set(['.git', '.graphyard', '.mainworks', '.claude', 'node_modules', 'dist', 'build', 'coverage', 'vendor', 'venv', '.venv', '__pycache__', 'test-results', 'playwright-report']);
const scanInteresting: RegExp[] = [
  /^(?:.+\/)?package\.json$/, /^pnpm-workspace\.yaml$/, /^pyproject\.toml$/, /^requirements(?:-dev)?\.txt$/, /^setup\.(?:py|cfg)$/, /^Pipfile$/, /^tox\.ini$/,
  /^Dockerfile(?:\.[^/]*)?$/, /^(?:docker-)?compose\.ya?ml$/, /^railway\.(?:json|toml)$/, /^vercel\.json$/, /^fly\.toml$/, /^netlify\.toml$/,
  /^\.nojekyll$/, /^CNAME$/, /^index\.html$/, /^\.env\.example$/, /^pytest\.ini$/, /^conftest\.py$/,
  /^\.github\/workflows\/[^/]+\.ya?ml$/, /^graphyard\.json$/, /^e2e\/cases\/[^/]+\.json$/,
];
const scanLimits = { files: 5000, depth: 6, bytes: 262_144, plainFilesPerDirectory: 500 };

/**
 * Read-only bounded walk that keeps only paths and whitelisted manifest/config text. Never executes
 * repository code and never refuses on size (GY-3871): the walk is breadth-first, so the root and
 * shallow manifests are read first; once the entry budget is spent it stops and marks the result
 * truncated, and a directory stops yielding plain files after 500 of them.
 */
export async function collectScanInput(root: string): Promise<ScanInput> {
  const files: string[] = [], contents: Record<string, string> = {};
  let seen = 0, skipped = 0;
  const queue: { prefix: string; depth: number }[] = [{ prefix: '', depth: 0 }];
  for (let next = 0; next < queue.length; next++) {
    const { prefix, depth } = queue[next]!;
    if (seen >= scanLimits.files) { skipped += queue.length - next; break; }
    const entries = await readdir(resolve(root, prefix || '.'), { withFileTypes: true }).catch((error: any) => { if (error.code === 'ENOENT') return []; throw error; });
    let plain = 0;
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink() || scanExcluded.has(entry.name)) continue;
      if (entry.isDirectory()) { if (depth < scanLimits.depth) queue.push({ prefix: path, depth: depth + 1 }); seen++; continue; }
      if (!entry.isFile()) continue;
      const interesting = scanInteresting.some(pattern => pattern.test(path));
      if (!interesting && (plain >= scanLimits.plainFilesPerDirectory || seen >= scanLimits.files)) { skipped++; continue; }
      if (!interesting) plain++;
      seen++;
      files.push(path);
      // The workflows `init --apply` generates are Mainworks's output, never an input to the next
      // scan: reading them back would make every apply change the scan it was applied from.
      if ((generatedWorkflowFiles as readonly string[]).includes(path) || path === deliveryWorkflowFile) continue;
      if (interesting) {
        const bytes = await readFile(resolve(root, path)).catch((error: any) => { if (error.code === 'ENOENT') return null; throw error; });
        if (bytes && bytes.length <= scanLimits.bytes) contents[path] = bytes.toString('utf8');
      }
    }
  }
  // Depth-first order, as callers have always seen it.
  const segments = new Map(files.map(file => [file, file.split('/')]));
  files.sort((left, right) => {
    const a = segments.get(left)!, b = segments.get(right)!;
    for (let index = 0; index < Math.min(a.length, b.length); index++) if (a[index] !== b[index]) return a[index]!.localeCompare(b[index]!);
    return a.length - b.length;
  });
  if (!skipped) return { files, contents };
  process.stderr.write(`Scanned ${seen} entries of this repository; skipped ${skipped} more.\n`);
  return { files, contents, truncated: { seen, skipped } };
}

const parseJson = (input: ScanInput, path: string): any | null => {
  const raw = input.contents[path];
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
};

const testFileLayout = (files: string[]) => {
  const layout: string[] = [];
  for (const directory of ['tests', 'test', 'spec', 'e2e']) if (files.some(f => f.startsWith(`${directory}/`))) layout.push(`${directory}/`);
  if (files.some(f => /(?:^|\/)[^/]+\.test\.[cm]?[jt]sx?$/.test(f) && !layout.some(d => f.startsWith(d)))) layout.push('**/*.test.*');
  if (files.some(f => /(?:^|\/)[^/]+\.spec\.[cm]?[jt]sx?$/.test(f) && !layout.some(d => f.startsWith(d)))) layout.push('**/*.spec.*');
  if (files.some(f => /(?:^|\/)test_[^/]+\.py$/.test(f))) layout.push('**/test_*.py');
  if (files.some(f => /(?:^|\/)[^/]+_test\.py$/.test(f))) layout.push('**/*_test.py');
  return layout;
};

export interface StackDetection {
  name: 'node' | 'python' | 'static' | 'unknown';
  evidence: string[];
  frameworks: string[];
  testLayout: string[];
  commands: { purpose: 'test' | 'static-analysis' | 'build'; command: string; check: string }[];
}

export function detectStack(input: ScanInput): StackDetection {
  const pkg = parseJson(input, 'package.json');
  if (pkg && typeof pkg === 'object') {
    const scripts: Record<string, string> = pkg.scripts ?? {};
    const dependencies = { ...pkg.dependencies, ...pkg.devDependencies };
    const frameworks = ['vitest', 'jest', '@playwright/test', 'cypress', 'mocha'].filter(name => dependencies[name]);
    // Node's built-in runner has no dependency to find; its test script names it (GY-1352).
    if (Object.values(scripts).some(script => typeof script === 'string' && /\bnode\b[^&|;]*\s--test\b/.test(script))) frameworks.push('node:test');
    const commands = (['test', 'typecheck', 'lint', 'build'] as const)
      .filter(script => typeof scripts[script] === 'string' && scripts[script])
      .map(script => ({ purpose: (script === 'build' ? 'build' : script === 'test' ? 'test' : 'static-analysis') as 'test' | 'build' | 'static-analysis', command: `npm run ${script}`, check: script }));
    return { name: 'node', evidence: ['package.json'], frameworks, testLayout: testFileLayout(input.files), commands };
  }
  const pythonMarker = ['pyproject.toml', 'requirements.txt', 'requirements-dev.txt', 'setup.py', 'setup.cfg', 'Pipfile'].find(name => input.files.includes(name));
  if (pythonMarker) {
    const manifest = input.contents[pythonMarker] ?? '';
    const frameworks = ['pytest', 'tox', 'unittest'].filter(name => manifest.includes(name) || input.files.includes(name === 'pytest' ? 'pytest.ini' : `${name}.ini`));
    const commands = frameworks.includes('pytest') ? [{ purpose: 'test' as const, command: 'python -m pytest -q', check: 'pytest' }] : [];
    return { name: 'python', evidence: [pythonMarker], frameworks, testLayout: testFileLayout(input.files), commands };
  }
  if (input.files.includes('index.html') || input.files.includes('.nojekyll') || input.files.includes('CNAME'))
    return { name: 'static', evidence: input.files.includes('index.html') ? ['index.html'] : ['.nojekyll'], frameworks: [], testLayout: [], commands: [] };
  return { name: 'unknown', evidence: [], frameworks: [], testLayout: [], commands: [] };
}

/** Whether a workflow's `on:` triggers on pull requests: the inline list, inline scalar or block form. */
const triggersPullRequest = (raw: string) => {
  const inlineList = /^on:\s*\[([^\]]*)\]/m.exec(raw);
  if (inlineList) return /\bpull_request\b/.test(inlineList[1]);
  const inline = /^on:\s+(\S.*)$/m.exec(raw);
  if (inline) return /\bpull_request\b/.test(inline[1]);
  let inOn = false;
  for (const line of raw.split('\n')) {
    if (/^\S/.test(line)) inOn = line.startsWith('on:');
    else if (inOn && /^  pull_request(?:\s*:|$)/.test(line)) return true;
  }
  return false;
};

/** Required-check candidates from workflow job ids and their explicit `name:` overrides. */
export function workflowCheckNames(input: ScanInput, options: { onlyPullRequest?: boolean } = {}): string[] {
  const names: string[] = [];
  const record = (name: string) => { if (!names.includes(name)) names.push(name); };
  for (const [path, raw] of Object.entries(input.contents)) {
    if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) continue;
    if (options.onlyPullRequest && !triggersPullRequest(raw)) continue;
    let inJobs = false, current: string | null = null, currentLabeled = false;
    for (const line of raw.split('\n')) {
      if (/^\S/.test(line)) { inJobs = line.startsWith('jobs:'); current = null; continue; }
      if (!inJobs) continue;
      const job = /^  ([\w-]+):\s*(?:#.*)?$/.exec(line);
      if (job) { current = job[1]; currentLabeled = false; record(current); continue; }
      const label = /^    name:\s*(.+?)\s*$/.exec(line);
      if (label && current && !currentLabeled) {
        currentLabeled = true;
        const cleaned = label[1].replace(/^['"]|['"]$/g, '');
        if (cleaned && cleaned !== current) { const at = names.indexOf(current); names.splice(at, 1); record(cleaned); current = cleaned; }
      }
    }
  }
  return names.slice(0, 10);
}

/**
 * GY-1480: the delivery workflow `init --scan --apply` writes for a repository with no CI of its
 * own, so the onboarding change gives the base branch a pull-request check from the first merge.
 * It is Mainworks's output like the candidate workflows, so a rescan never reads it back as the
 * repository's own CI: the repository still has none, and the apply renders it unchanged.
 */
const deliveryWorkflowFile = '.github/workflows/graphyard-delivery.yml';
/** The job of the delivery workflow a pull request is gated on: it passes only when build and test both passed. */
const deliveryGateJob = 'graphyard-gate';

/**
 * Whether the scan found no CI of the repository's own: no workflow of its own runs on pull requests.
 * A stale-issue bot, a labeler or a push-only deploy reports no check a pull request could wait on,
 * so it does not count; Mainworks's generated workflows never count (the scan never reads them).
 */
export const hasNoCi = (input: ScanInput) =>
  !Object.entries(input.contents).some(([path, raw]) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path) && path !== deliveryWorkflowFile
    && !(generatedWorkflowFiles as readonly string[]).includes(path) && triggersPullRequest(raw));

/** The branch origin's HEAD names, else main: where the delivery workflow's push runs. */
const originBase = (root: string) => {
  try { return execFileSync('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().replace(/^origin\//, '') || 'main'; }
  catch { return 'main'; }
};

/**
 * GY-1901: under the local mode, remove the delivery workflow an earlier mode generated; null when
 * there is none. Only the exact render is removed: an edited file is kept and reported as drift.
 */
export async function removeDeliveryWorkflow(root: string, base = originBase(root)): Promise<{ path: string; state: 'removed' | 'drift' } | null> {
  const target = resolve(root, deliveryWorkflowFile);
  let current: string;
  try { current = await readFile(target, 'utf8'); } catch (error: any) { if (error.code === 'ENOENT') return null; throw error; }
  if (current !== renderDeliveryWorkflow(detectStack(await collectScanInput(root)), base).content) return { path: deliveryWorkflowFile, state: 'drift' };
  await rm(target);
  return { path: deliveryWorkflowFile, state: 'removed' };
}

/**
 * The minimal delivery workflow for the detected stack: a build job and a test job, then Mainworks's
 * gate job, which fails unless both passed, so one check name gates a pull request whatever the
 * stack later adds. Superseded pull-request runs are cancelled; runs on the base never are.
 */
function renderDeliveryWorkflow(stack: Pick<StackDetection, 'name' | 'frameworks' | 'commands'>, base = 'main'): { path: string; content: string } {
  const has = (check: string) => stack.commands.some(command => command.check === check);
  const setup = stack.name === 'node'
    ? `      - uses: actions/setup-node@v4
        with: { node-version: '24' }
      - run: if [ -f package-lock.json ]; then npm ci; else npm install; fi`
    : stack.name === 'python'
      ? `      - uses: actions/setup-python@v5
        with: { python-version: '3.12' }
      - run: if [ -f requirements.txt ]; then pip install -r requirements.txt; elif [ -f pyproject.toml ]; then pip install -e .; fi${stack.frameworks.includes('pytest') ? ' && pip install pytest' : ''}`
      : '';
  const nothing = (what: string) => `echo "No ${what} step was detected for this repository; replace this line with its ${what} command"`;
  const build = stack.name === 'node'
    ? [has('build') ? 'npm run build' : null, has('typecheck') ? 'npm run typecheck' : null, has('lint') ? 'npm run lint' : null].filter(Boolean).join(' && ') || nothing('build')
    : stack.name === 'python' ? 'python -m compileall -q .' : nothing('build');
  const testCommand = stack.name === 'node'
    ? has('test') ? 'npm test' : nothing('test')
    : stack.name === 'python'
      ? stack.frameworks.includes('pytest') ? 'python -m pytest -q' : 'python -m unittest discover || [ $? -eq 5 ]'
      : nothing('test');
  const job = (name: string, command: string) => `  ${name}:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
${setup ? `${setup}
` : ''}      - run: ${command}
`;
  return { path: deliveryWorkflowFile, content: `name: Mainworks delivery
# Written by mainworks init --scan --apply because no workflow of this repository ran on pull requests.
# Edit the build and test commands freely (a rerun keeps your edits); ${deliveryGateJob} passes only when both jobs passed.
on:
  pull_request:
  push:
    branches: [${JSON.stringify(base)}]
permissions:
  contents: read
concurrency:
  group: \${{ github.workflow }}-\${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}
jobs:
${job('build', build)}${job('test', testCommand)}  ${deliveryGateJob}:
    needs: [build, test]
    if: always()
    runs-on: ubuntu-latest
    steps:
      - run: test "$BUILD" = success && test "$TEST" = success
        env:
          BUILD: \${{ needs.build.result }}
          TEST: \${{ needs.test.result }}
` };
}

type DeployTarget = 'railway' | 'vercel' | 'fly' | 'github-pages' | 'container-registry' | 'none';

export interface DeployDetection { target: DeployTarget; evidence: string[]; verification: string; proofName: string }

const deployVerification: Record<Exclude<DeployTarget, 'none'>, string> = {
  railway: 'Railway deploys each application from git on its own; Mainworks deploys nothing there. Declare each app\'s versionUrl in graphyard.json delivery.applications (an endpoint answering the commit it serves, such as RAILWAY_GIT_COMMIT_SHA); Mainworks observes it and master status names an app that lags main or fails to answer.',
  vercel: 'Inspect the Vercel deployment for the candidate (VERCEL_GIT_COMMIT_SHA in its build metadata or the deployments API) and compare it with the candidate SHA before recording deploy evidence.',
  fly: 'Run fly status (or the releases API) for the application and confirm the active release was built from the candidate SHA before recording deploy evidence.',
  'github-pages': 'Publish a versioned artifact (for example version.json containing the commit SHA) during the Pages build, then fetch it from the deployed site and compare it with the candidate SHA before recording deploy evidence.',
  'container-registry': 'Tag the candidate image with its SHA (and org.opencontainers.image.revision), resolve the pushed digest in the registry, and verify the deployed runtime reports that digest before recording deploy evidence.',
};

export function detectDeploy(input: ScanInput, stack: StackDetection): DeployDetection {
  const find = (name: string) => input.files.find(file => file === name || file.startsWith(`${name}.`));
  const platform = (['railway', 'vercel', 'fly'] as const).find(name => find(name));
  if (platform) return { target: platform, evidence: [find(platform)!], verification: deployVerification[platform], proofName: 'manual:deployed-sha' };
  // A monorepo deploys each app from its own railway-<app>.json or <package>/railway.json (GY-3202).
  const railway = discoverWorkspaces(input).railway.map(entry => entry.file);
  if (railway.length) return { target: 'railway', evidence: railway, verification: deployVerification.railway, proofName: 'manual:deployed-sha' };
  const containerFiles = input.files.some(file => /^Dockerfile(?:\.[^/]*)?$/.test(file)) || input.files.some(file => /^(?:docker-)?compose\.ya?ml$/.test(file));
  const pages = input.files.includes('.nojekyll') || input.files.includes('CNAME') || (stack.name === 'static' && !containerFiles);
  if (pages) return { target: 'github-pages', evidence: input.files.includes('.nojekyll') ? ['.nojekyll'] : input.files.includes('CNAME') ? ['CNAME'] : ['static site without a server runtime'], verification: deployVerification['github-pages'], proofName: 'manual:deployed-sha' };
  if (containerFiles) return { target: 'container-registry', evidence: [input.files.find(file => /^Dockerfile/.test(file)) ?? 'compose.yaml'], verification: deployVerification['container-registry'], proofName: 'manual:deployed-sha' };
  return { target: 'none', evidence: [], verification: 'No deploy target was detected. Record deploy verification as an explicit manual proof or add a target before treating a merged change as deployed.', proofName: 'manual:deployed-sha' };
}

const databaseHint = /postgres|mysql|mongo|redis|cockroach|mariadb|mssql|sqlserver/i;

/** Shared backing data detected in manifests, compose services, or environment examples. */
export function hasSharedDatabase(input: ScanInput): { detected: boolean; evidence: string[] } {
  const evidence: string[] = [];
  const pkg = parseJson(input, 'package.json');
  const dependencies = { ...pkg?.dependencies, ...pkg?.devDependencies };
  for (const [name] of Object.entries(dependencies)) if (databaseHint.test(name)) evidence.push(`package.json dependency ${name}`);
  for (const manifest of ['requirements.txt', 'requirements-dev.txt']) for (const line of (input.contents[manifest] ?? '').split('\n'))
    if (databaseHint.test(line) && line.trim() && !line.trim().startsWith('#')) { evidence.push(`${manifest} requirement`); break; }
  for (const key of Object.keys(input.contents)) {
    if (/^(?:docker-)?compose\.ya?ml$/.test(key) && databaseHint.test(input.contents[key])) { evidence.push(`${key} service image`); continue; }
    if (key === '.env.example' && /(?:DATABASE|REDIS|POSTGRES|MYSQL|MONGO)[_A-Z]*URL/i.test(input.contents[key]) && databaseHint.test(input.contents[key])) evidence.push('.env.example connection URL');
  }
  return { detected: evidence.length > 0, evidence: [...new Set(evidence)].slice(0, 5) };
}

export type EnvironmentTopology = 'ephemeral' | 'pooled' | 'partial';

/**
 * Candidate-bound-environment invariant: ephemeral where the stack allows,
 * pooled or partial with explicit data isolation where it does not.
 */
export function environmentTopology(deploy: DeployDetection, database: { detected: boolean; evidence: string[] }): { topology: EnvironmentTopology; declaration: string } {
  if (deploy.target === 'none') return { topology: 'partial', declaration: 'No deploy target was detected, so only CI-level isolation exists today. The operator must add a deploy target or accept that environment verification is partial, and any shared backing service requires declared data isolation between candidates.' };
  if (deploy.target === 'container-registry' && database.detected) return { topology: 'pooled', declaration: `Candidates deploy as isolated containers, but a shared backing datastore was detected (${database.evidence.join(', ')}). Environments are pooled: every candidate must receive isolated data — a per-candidate schema or database seeded from structure only — so concurrent candidates cannot observe each other's state.` };
  return { topology: 'ephemeral', declaration: deploy.target === 'github-pages'
    ? 'Each candidate deploys to a disposable static target created from its own commit and discarded after review; nothing persists between candidates.'
    : `Each candidate deploys to its own ${deploy.target} environment built from its commit and destroyed after review. Any backing datastore must be a per-candidate copy seeded from structure${database.detected ? ` (a shared ${database.evidence.join(', ')} was detected and must not be reused across candidates)` : ''}, never shared live state.` };
}

// --- The merge gate: which checks block a pull request, and which run per candidate (GY-1102) ---

/** Names of checks that are fast by construction: compiling, typing, linting, and the plain unit run. */
const fastCheck = /^(?:build|compile|typecheck|type-check|types|tsc|lint|eslint|format(?::check)?|check|test|tests|unit|test:unit|unit-tests?|pytest)$/i;
/** Names or commands that mark a long suite: integration, end-to-end, soak and their kin. */
const longSuite = /e2e|end-to-end|integration|soak|load|stress|perf|benchmark|acceptance|recover|chart|smoke|browser|playwright|cypress|selenium|visual/i;
/** Scripts that are tooling, not checks: servers, watchers, lifecycle hooks. */
const notACheck = /watch|^(?:dev|start|serve|preview|prepare|deploy|release|format|clean)(?::|$)|^(?:pre|post)[a-z]/i;
const checkLike = /^(?:build|typecheck|type-check|lint|test|check|e2e|integration|soak)(?::|$)/i;

/**
 * Splits a repository's checks into the pre-merge gate (build, typecheck, lint and fast unit
 * checks) and the per-candidate set (integration, E2E, soak). A check that is not recognisably
 * fast goes to the per-candidate set: the gate holds only what is demonstrably quick, and the
 * split is shown for confirmation before it is applied, so the operator moves a check in one
 * edit of graphyard.json rather than discovering a slow gate later.
 */
function classifyChecks(input: ScanInput, stack: StackDetection = detectStack(input)): { preMerge: GateCheck[]; perCandidate: GateCheck[] } {
  const preMerge: GateCheck[] = [], perCandidate: GateCheck[] = [];
  const known = (check: string) => [...preMerge, ...perCandidate].some(entry => entry.check === check);
  const place = (check: string, command: string | null, source: GateCheck['source']) => {
    if (known(check)) return;
    const text = `${check} ${command ?? ''}`;
    if (longSuite.test(text)) perCandidate.push({ check, command, source, reason: 'an integration, end-to-end or soak suite: it runs against the pinned candidate SHA' });
    else if (fastCheck.test(check)) preMerge.push({ check, command, source, reason: 'build, typecheck, lint or fast unit check: required on every pull request' });
    else perCandidate.push({ check, command, source, reason: 'not recognisably fast, so it runs per candidate; move it to preMerge in graphyard.json to require it on pull requests' });
  };
  const pkg = parseJson(input, 'package.json');
  if (stack.name === 'node' && pkg && typeof pkg === 'object') {
    const scripts: Record<string, unknown> = pkg.scripts ?? {};
    for (const [name, body] of Object.entries(scripts)) {
      if (typeof body !== 'string' || !body || notACheck.test(name)) continue;
      if (checkLike.test(name) || longSuite.test(name)) place(name, `npm run ${name}`, 'script');
    }
  } else for (const command of stack.commands) place(command.check, command.command, 'script');
  // A browser framework the scripts never run is still the repository's E2E suite.
  const runs = (pattern: RegExp) => perCandidate.some(entry => pattern.test(`${entry.check} ${entry.command ?? ''}`)) || Object.values(pkg?.scripts ?? {}).some(body => typeof body === 'string' && pattern.test(body));
  if (stack.frameworks.includes('@playwright/test') && !runs(/playwright/)) place('playwright', 'npx playwright test', 'framework');
  if (stack.frameworks.includes('cypress') && !runs(/cypress/)) place('cypress', 'npx cypress run', 'framework');
  // Pull-request jobs the repository's CI already runs keep their names; their own workflow runs them.
  for (const job of workflowCheckNames(input, { onlyPullRequest: true })) place(job, null, 'workflow');
  return { preMerge: preMerge.slice(0, 20), perCandidate: perCandidate.slice(0, 20) };
}

/**
 * GY-1480: the merge gate of a repository whose only CI is the generated delivery workflow. The
 * workflow's jobs are build, test and the gate job, so pull requests require the gate job, the one
 * check that workflow reports for every stack; a check named after a script (typecheck, lint,
 * pytest) would never report. Long suites with a command stay per candidate, where the candidate
 * workflow runs them; under per-pr no workflow would run them on a pull request, so none is required.
 */
function deliveryWorkflowGate(classified: MergeGate, mode: DeliveryMode): MergeGate {
  return {
    preMerge: [{ check: deliveryGateJob, command: null, source: 'workflow', reason: `Mainworks's generated delivery workflow (${deliveryWorkflowFile}): passes only when its build and test jobs passed` }],
    perCandidate: mode === 'per-pr' ? [] : classified.perCandidate.filter(entry => entry.command),
  };
}

/**
 * The repository's delivery policy as a scan proposes it: the committed graphyard.json `delivery`
 * when the repository has one (its own reviewed choice, which a rescan must not undo), otherwise
 * the classified split, the adapter the deploy target implies, and the default cadence. Explicit
 * choices passed to `init --scan` win over both. A repository with no committed policy whose control
 * plane merges (`merger` control-plane, the default of a new install) is proposed the local mode
 * (GY-1901) with its detected applications and case bindings; an explicit `github` merger, or one
 * not known, keeps the GitHub release-candidate or per-PR model.
 * A committed declaration whose applications or case bindings are invalid refuses with the reason.
 */
export function proposeDelivery(input: ScanInput, deploy: DeployDetection, stack: StackDetection, overrides: { mode?: DeliveryMode; candidateSchedule?: string | null; merger?: string | null } = {}): DeliveryPolicy {
  let committed: DeliveryPolicy | null = null;
  const declared = parseJson(input, 'graphyard.json')?.delivery;
  const parsed = deliveryPolicySchema.safeParse(declared);
  if (parsed.success) committed = parsed.data;
  else if (declared !== undefined) {
    const declarations = parsed.error.issues.filter(issue => ['applications', 'cases'].includes(String(issue.path[0])));
    if (declarations.length) throw new Error(`graphyard.json delivery declares applications or case bindings Mainworks cannot use: ${declarations.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}. Correct them, then rescan`);
  }
  const unknownCases = committed ? applicationProblems(committed, caseIdsOf(input.files)).filter(problem => problem.includes('does not exist')) : [];
  if (unknownCases.length) throw new Error(`${unknownCases.join('; ')}`);
  // A repository with no deploy target has no UAT or production to promote a candidate to, so
  // under the GitHub merger each pull request is its own delivery (setup-from-zero step 12).
  const mode = overrides.mode ?? committed?.mode ?? (overrides.merger === 'control-plane' ? 'local' : deploy.target === 'none' ? 'per-pr' : 'release-candidate');
  // The local mode generates no workflow, so a repository without CI gets no graphyard-gate to wait on either.
  const mergeGate = committed?.mergeGate ?? (hasNoCi(input) && mode !== 'local' ? deliveryWorkflowGate(classifyChecks(input, stack), mode) : classifyChecks(input, stack));
  let local = {};
  if (mode === 'local') {
    const detected = detectApplications(input.files, input.contents, stack.commands.find(command => command.check === 'build')?.command ?? null);
    // Workspace packages with a start script join as node applications once that kind parses (GY-3201).
    const nodeApplications = discoverWorkspaces(input).proposedApplications.filter(application => applicationSchema.safeParse(application).success
      && !detected.applications.some(existing => existing.id === application.id)) as unknown as typeof detected.applications;
    local = { ...localDeliveryDefaults, ...detected, applications: [...detected.applications, ...nodeApplications] };
  }
  const kept = Object.fromEntries((['previews', 'candidateMaxChanges', 'productionVerification', 'applications', 'cases'] as const).filter(key => committed?.[key] !== undefined).map(key => [key, committed![key]]));
  return deliveryPolicySchema.parse({
    mode,
    mergeGate,
    candidateSchedule: overrides.candidateSchedule !== undefined ? overrides.candidateSchedule : committed ? committed.candidateSchedule : defaultCandidateSchedule,
    // Mainworks deploys through commands the operator names; Railway deploys from git on its own.
    deploy: committed?.deploy ?? { adapter: 'command', uat: null, production: null },
    ...local, ...kept,
  });
}

/** The split as the operator reads it before applying: one line per check, in the set it lands in. */
export function describeMergeGate(policy: DeliveryPolicy): string[] {
  const line = (entry: GateCheck) => `${entry.check}${entry.command ? ` (${entry.command})` : ''}: ${entry.reason}`;
  if (policy.mode === 'per-pr') return [
    'per-pr: every check below is required on each pull request; no release candidate is cut',
    ...[...policy.mergeGate.preMerge, ...policy.mergeGate.perCandidate].map(entry => `required on pull requests — ${line(entry)}`),
  ];
  return [
    ...policy.mergeGate.preMerge.map(entry => `pre-merge — ${line(entry)}`),
    ...policy.mergeGate.perCandidate.map(entry => `per-candidate — ${line(entry)}`),
    ...(policy.mode === 'local' ? [
      `local: changes preview locally (${policy.previews ?? 'local'}), candidates hold at most ${policy.candidateMaxChanges ?? 5} changes, production verification ${policy.productionVerification === false ? 'off' : 'required'}; no GitHub Actions workflow is generated`,
      ...(policy.applications ?? []).map(application => `application ${application.id} (${application.kind}: ${application.kind === 'compose' ? `${application.file} ${application.service}:${application.port}` : application.directory}), cases ${Object.entries(policy.cases ?? {}).filter(([, id]) => id === application.id).map(([id]) => id).join(', ') || 'none'}`),
    ] : [`candidates: ${policy.candidateSchedule ? `cut on schedule ${policy.candidateSchedule} and on demand` : 'cut on demand only'}; deployed to UAT then production through the ${policy.deploy.adapter} adapter`]),
  ];
}

const agentRuntimes = ['claude', 'codex', 'gemini', 'opencode', 'copilot', 'cursor', 'qwen', 'amp', 'grok', 'kimi', 'kiro', 'droid', 'cline', 'devin', 'hermes', 'kilo', 'qodercli', 'maki', 'agy', 'omp', 'mastracode', 'pi'] as const;

/** Runtimes present on this machine, probed without executing anything. */
export function availableRuntimes(searchPath: string | undefined = process.env.PATH, check: (candidate: string) => boolean = candidate => {
  try { accessSync(candidate, fsConstants.X_OK); return true; } catch { return false; }
}) {
  const found: string[] = [];
  for (const directory of (searchPath ?? '').split(':')) {
    if (!directory || directory === '.') continue;
    for (const kind of agentRuntimes) if (!found.includes(kind) && check(resolve(directory, kind))) found.push(kind);
  }
  return found;
}

const proposedWorkerProfileSchema = z.object({
  name: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/),
  principal: z.string().trim().min(1).max(200),
  agentName: sessionNameField,
  mode: z.literal('launch'),
  kind: z.enum(agentRuntimes),
  credentialFile: z.string().startsWith('/'),
  agentArgs: z.array(z.string().max(1000)).max(30),
  environment: z.record(z.string(), z.string()),
}).strict();

const proofPrefix = (purpose: 'test' | 'static-analysis' | 'build') => purpose === 'test' ? 'integration' : 'unit';
const proofName = (purpose: 'test' | 'static-analysis' | 'build', check: string) =>
  `${proofPrefix(purpose)}:${check.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'check'}`;

export const setupProposalSchema = z.object({
  version: z.literal(1),
  repository: z.string().min(1),
  server: z.string().nullable(),
  stack: z.object({ name: z.enum(['node', 'python', 'static', 'unknown']), evidence: z.array(z.string()), frameworks: z.array(z.string()), testLayout: z.array(z.string()) }).strict(),
  ci: z.object({ system: z.string(), jobs: z.array(z.string()).max(12) }).strict(),
  checks: z.array(z.string()).max(12),
  commands: z.array(z.object({ purpose: z.enum(['test', 'static-analysis', 'build']), command: z.string(), check: z.string() }).strict()).max(12),
  proofs: z.array(z.object({ name: z.string(), command: z.string().nullable(), check: z.string().nullable() }).strict()).max(12),
  deploy: z.object({ target: z.enum(['railway', 'vercel', 'fly', 'github-pages', 'container-registry', 'none']), verification: z.string(), proofName: z.string(), evidence: z.array(z.string()) }).strict(),
  environment: z.object({ topology: z.enum(['ephemeral', 'pooled', 'partial']), declaration: z.string() }).strict(),
  policy: z.object({ checks: z.array(z.string()), review: z.boolean(), reviewProvider: z.string(), evidenceExpectations: z.string() }).strict(),
  profiles: z.object({
    workers: z.array(proposedWorkerProfileSchema).max(2),
    reviewer: z.object({ provider: z.string(), note: z.string() }).strict(),
  }).strict(),
  githubApp: z.object({ name: z.string(), repository: z.string(), flow: z.string() }).strict().nullable(),
  /** Monorepo discovery (GY-3202); present only when found, so proposals of single-package repositories keep their digest. */
  workspacePackages: z.array(z.object({ name: z.string(), directory: z.string(), scripts: z.record(z.string(), z.string()) }).strict()).optional(),
  railway: z.array(z.object({ app: z.string().nullable(), file: z.string() }).strict()).optional(),
  proposedApplications: z.array(z.object({ id: z.string(), kind: z.literal('node'), directory: z.string(), build: z.string().nullable(), start: z.string() }).strict()).optional(),
  /** The merge gate and release-candidate policy (GY-1102); optional so proposals stored before it still load. */
  delivery: deliveryPolicySchema.optional(),
}).strict();
export type SetupProposal = z.infer<typeof setupProposalSchema>;

export function buildProposal(input: ScanInput, options: { repository?: string | null; server?: string | null; runtimes?: string[]; credentialDirectory?: string; delivery?: { mode?: DeliveryMode; candidateSchedule?: string | null; merger?: string | null } } = {}): SetupProposal {
  const stack = detectStack(input);
  const deploy = detectDeploy(input, stack);
  const database = hasSharedDatabase(input);
  const topology = environmentTopology(deploy, database);
  const jobs = workflowCheckNames(input), prJobs = workflowCheckNames(input, { onlyPullRequest: true });
  const ci = { system: Object.keys(input.contents).some(path => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) ? 'github-actions' : 'none', jobs };
  const fallbackJobs = prJobs.length ? prJobs : jobs;
  const checks = [...new Set([...stack.commands.map(command => command.check), ...(stack.commands.length ? [] : fallbackJobs)])].slice(0, 12);
  const delivery = proposeDelivery(input, deploy, stack, options.delivery);
  // Under the candidate model a pull request waits only for the pre-merge set. A repository with no
  // CI waits for what the generated delivery workflow reports (GY-1480), never a script's name; under
  // the local mode (GY-1901) it has no workflow, so no GitHub check is required at all.
  const policyChecks = hasNoCi(input) ? (delivery.mode === 'local' ? [] : requiredPullRequestChecks(delivery).slice(0, 12))
    : delivery.mode === 'per-pr' ? checks : checks.filter(check => delivery.mergeGate.preMerge.some(entry => entry.check === check));
  const proofs = [
    ...stack.commands.filter(command => command.purpose !== 'build').map(command => ({ name: proofName(command.purpose, command.check), command: command.command, check: command.check })),
    { name: deploy.proofName, command: null, check: null },
  ];
  const repository = options.repository ?? 'unknown';
  const repoSlug = repository.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'repository';
  const runtimes = (options.runtimes ?? []).filter(kind => (agentRuntimes as readonly string[]).includes(kind));
  // Worker credentials sit beside the installation's own, under GRAPHYARD_CONFIG_HOME when set (GY-1412).
  const credentialDirectory = options.credentialDirectory ?? resolve(configHome(), 'workers');
  const workers = runtimes.slice(0, 2).map((kind, index) => proposedWorkerProfileSchema.parse({
    name: `${kind}-primary`, principal: `worker-${index + 1}`, agentName: suffixedSessionName(repoSlug, kind, String(index + 1)),
    mode: 'launch', kind, credentialFile: resolve(credentialDirectory, `${kind}-primary.token`), agentArgs: [], environment: {},
  }));
  return setupProposalSchema.parse({
    version: 1, repository, server: options.server ?? null,
    stack: { name: stack.name, evidence: stack.evidence, frameworks: stack.frameworks, testLayout: stack.testLayout },
    ci, checks, commands: stack.commands,
    proofs,
    deploy,
    environment: topology,
    policy: { checks: policyChecks, review: true, reviewProvider: 'github',
      evidenceExpectations: 'Automated proofs are submitted only by a trusted producer credential in protected CI, for the exact candidate SHA with executed > 0 and skipped = 0. Manual proofs are inspected and submitted by a separate operator session. Implementation workers never hold producer or admin credentials.' },
    profiles: { workers, reviewer: { provider: 'github', note: 'An independent reviewer session records its verdict on the submitted code.' } },
    githubApp: options.repository && /^[\w.-]+\/[\w.-]+$/.test(options.repository) ? { name: `Mainworks ${repository.replace('/', '-')}`, repository, flow: 'github-setup' } : null,
    ...Object.fromEntries(Object.entries(discoverWorkspaces(input)).filter(([, list]) => list.length)),
    delivery,
  });
}

/** Stable JSON with recursively sorted keys, so digests do not depend on property order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value as object).sort().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

/**
 * The `mainworks install` that already owns this repository's identities, as `init --scan --apply`
 * must reuse them (GY-1413): its install directory and the App a pull-request-era install recorded
 * (null for every install since GY-2010), or null when the repository has no install on this
 * machine. Its identities belong to the server it installed, so an
 * apply that selects another server (`url`) is refused too: onboarding written for that server
 * with no principals or App of its own could not authenticate its agents. A null `url` selects the
 * install's own server.
 */
export async function installedOnboarding(root: string, repository: string, url: string | null, configHome?: string) {
  const directory = installDirectory(installIdFor(repository), configHome);
  const record = await readInstallRecord(directory);
  if (!record || record.repository.toLowerCase() !== repository.toLowerCase()) return null;
  const origin = (value: string) => { try { return new URL(value).origin; } catch { return value; } };
  if (url && (!record.url || origin(url) !== origin(record.url))) throw new Error(`mainworks install --apply owns ${repository}'s identities for ${record.url ?? 'its own server'} (${resolve(directory, 'install.json')}), not ${url}. Rerun init --scan --apply with --url ${record.url ?? 'that server'}; init mints no principals for another server beside the install's. Nothing was written in ${root}.`);
  return { directory, url: record.url, githubApp: record.github ? { appId: record.github.appId, slug: record.github.slug } : null };
}

// --- Filing the onboarding change as a work item (GY-1478) -----------------------------------------

/**
 * The checks the onboarding item waits for: the pull-request checks the delivery policy the
 * onboarding wrote into graphyard.json requires (what branch protection requires too), or null
 * when it names none, which leaves the control plane's default.
 */
export async function onboardingChecks(root: string): Promise<string[] | null> {
  let delivery: unknown;
  try { delivery = JSON.parse(await readFile(resolve(root, 'graphyard.json'), 'utf8'))?.delivery; } catch { return null; }
  const policy = deliveryPolicySchema.safeParse(delivery);
  const checks = policy.success ? [...new Set(requiredPullRequestChecks(policy.data))].slice(0, 30) : [];
  return checks.length ? checks : null;
}

/**
 * The repository's first E2E case id, alphabetically: the one its onboarding item names as the
 * `e2e:` proof every item owes (GY-3037). Onboarding's apply leaves at least one case on disk —
 * `e2e/cases/served-head.json` when the repository had none — so null means an apply that has not
 * run, and the create of an item naming no case is refused as the rule refuses it.
 */
export async function onboardingFirstCase(root: string): Promise<string | null> {
  const names = await readdir(resolve(root, 'e2e/cases')).catch((error: any) => { if (error.code === 'ENOENT') return [] as string[]; throw error; });
  return names.filter(name => name.endsWith('.json')).sort().map(name => name.slice(0, -'.json'.length))[0] ?? null;
}

export interface OnboardingFiling {
  /** The control plane's address and the operator's admin credential: only an operator may create, claim and submit for an item it files. */
  server: string; token: string;
  /** The onboarding commit on `graphyard/onboarding`, submitted like a worker's `complete --head`, and the checks its item requires (null: the control plane's default). */
  commit: string; checks: string[] | null;
  /** The repository's first E2E case, which the item's criterion names as its `e2e:` proof (GY-3037). */
  caseId: string | null;
  /** Where the workspace is registered: this machine, and a path under the checkout no worktree uses. */
  host: string; path: string;
  /** Fixed before the first try: each step's idempotency key derives from it, so a rerun replays the filing instead of filing twice. */
  requestId: string;
}

/**
 * File the onboarding change as a work item (GY-1478 AC-1): create it, release it, claim it,
 * register the onboarding branch as its workspace and submit the commit's head, as a worker's
 * `complete --head` would. Submitted, it holds no lease and the loop owns it: the reviewer reviews
 * it, the checks run and the control plane merges it under the normal gates.
 */
export async function fileOnboardingWork(filing: OnboardingFiling, fetcher: typeof fetch = fetch, now: () => number = Date.now): Promise<{ key: string; id: string }> {
  const call = async (path: string, step: string, body?: unknown) => {
    const response = await fetcher(`${filing.server.replace(/\/+$/, '')}/api/${path}`, { method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(60_000),
      ...(body === undefined ? { headers: { Authorization: `Bearer ${filing.token}` } }
        : { body: JSON.stringify(body), headers: { Authorization: `Bearer ${filing.token}`, 'Content-Type': 'application/json', 'Idempotency-Key': `${filing.requestId}-${step}` } }) });
    const answer = await response.json().catch(() => null) as any;
    if (!response.ok) throw new Error(`the control plane refused the onboarding item's ${step}: ${String(answer?.error ?? answer?.message ?? response.status).slice(0, 300)}`);
    return answer;
  };
  const created = await call('work', 'create', onboardingWorkRequest(filing.commit, filing.checks, filing.caseId));
  const id = typeof created?.id === 'string' ? created.id : '', key = typeof created?.key === 'string' ? created.key : '';
  if (!id || !key) throw new Error('the control plane named no work item for the onboarding change');
  await call(`work/${id}/ready`, 'ready', {});
  // The lease-bound steps are keyed by the epoch they act under, read afresh: a rerun after an
  // earlier try's lease lapsed claims a new epoch instead of replaying the expired claim's receipt.
  const item = await call(`work/${id}`, 'read');
  if (item?.submission) return { key, id };
  const live = item?.lease && Date.parse(item.lease.expiresAt) > now() ? Number(item.lease.epoch) : null;
  const claim = live === null ? await call(`work/${id}/claim`, `claim-${Number(item?.epoch) || 0}`, {}) : null;
  const claimed = live ?? claim?.lease?.epoch ?? claim?.epoch;
  const epoch = Number(claimed);
  if (!Number.isSafeInteger(epoch) || epoch <= 0) throw new Error(`claiming ${key} named no epoch`);
  await call(`work/${id}/workspace`, `workspace-${epoch}`, { epoch, host: filing.host, path: filing.path, branch: onboardingBranch });
  await call(`work/${id}/submit`, `submit-${epoch}`, { epoch, head: filing.commit });
  return { key, id };
}
