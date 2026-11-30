import { execFileSync } from 'node:child_process';
import { runChild } from './child-runner.js';
import { accessSync, constants as fsConstants } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { z } from 'zod';
import { configHome, installDirectory, readInstallRecord } from './install/secrets.js';
import { sessionNameField, suffixedSessionName } from './session-name.js';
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

// --- Read-only repository scan -----------------------------------------------

export interface ScanInput { files: string[]; contents: Record<string, string>; truncated?: { seen: number; skipped: number } }

const workflowFile = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const deliveryWorkflowFile = '.github/workflows/graphyard-delivery.yml';
const deliveryGateJob = 'graphyard-gate';
// Skip runtime/build/VCS directories so bounded scans never choke on .claude worktrees or dependencies.
const scanExcluded = new Set(['.git', '.graphyard', '.mainworks', '.claude', 'node_modules', 'dist', 'build', 'coverage', 'vendor', 'venv', '.venv', '__pycache__', 'test-results', 'playwright-report']);
const scanInteresting: RegExp[] = [
  /^(?:.+\/)?package\.json$/, /^pnpm-workspace\.yaml$/, /^pyproject\.toml$/, /^requirements(?:-dev)?\.txt$/, /^setup\.(?:py|cfg)$/, /^Pipfile$/, /^tox\.ini$/,
  /^Dockerfile(?:\.[^/]*)?$/, /^(?:docker-)?compose\.ya?ml$/, /^railway\.(?:json|toml)$/, /^vercel\.json$/, /^fly\.toml$/, /^netlify\.toml$/,
  /^\.nojekyll$/, /^CNAME$/, /^index\.html$/, /^\.env\.example$/, /^pytest\.ini$/, /^conftest\.py$/,
  workflowFile, /^graphyard\.json$/, /^e2e\/cases\/[^/]+\.json$/,
];
const scanLimits = { files: 5000, depth: 6, bytes: 262_144, plainFilesPerDirectory: 500 };

const isInteresting = (path: string) => scanInteresting.some(pattern => pattern.test(path));
const isGeneratedWorkflow = (path: string) => (generatedWorkflowFiles as readonly string[]).includes(path) || path === deliveryWorkflowFile;

async function readScanFile(root: string, path: string, ignoreErrors = false): Promise<string | null> {
  const bytes = await readFile(resolve(root, path)).catch((error: any) => {
    if (ignoreErrors || error.code === 'ENOENT') return null;
    throw error;
  });
  return bytes && bytes.length <= scanLimits.bytes ? bytes.toString('utf8') : null;
}

const parseJson = (input: ScanInput, path: string): any => {
  const raw = input.contents[path];
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
};

export async function discover(root: string) {
  let repository: string | null = null;
  try { repository = repositoryFromRemote((await runChild('git', ['remote', 'get-url', 'origin'], { cwd: root })).trim()); } catch { /* no remote */ }
  let workflows: string[] = [];
  try { workflows = (await readdir(resolve(root, '.github/workflows'))).filter(f => /\.ya?ml$/.test(f)); } catch { /* no CI */ }
  const top = await readdir(root, { withFileTypes: true }).catch(() => []);
  const files = top.filter(entry => entry.isFile()).map(entry => entry.name), contents: Record<string, string> = {};
  for (const name of files) if (isInteresting(name)) {
    const text = await readScanFile(root, name, true);
    if (text !== null) contents[name] = text;
  }
  const pkg = parseJson({ files, contents }, 'package.json') ?? {};
  return {
    repository, scripts: Object.keys(pkg.scripts ?? {}), frameworks: detectStack({ files, contents }).frameworks, workflows,
    proposedChecks: ['test', 'typecheck'].filter(name => pkg.scripts?.[name]),
    lifecycle: ['ready', 'build', 'review', 'test', 'acceptance', 'merge', 'done'],
  };
}

export async function saveDiscovery(root: string) {
  const discovery = await discover(root);
  const directory = await localDirectory(root);
  await writeFile(resolve(directory, 'project.json'), JSON.stringify(discovery, null, 2), { mode: 0o600 });
  return discovery;
}

export async function localDirectory(root: string) {
  const directory = stateDirectory(root), name = basename(directory);
  const tracked = execFileSync('git', ['ls-files', '--', name], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (tracked.trim()) throw new Error(`${name} contains tracked files; untrack and inspect them before saving credentials`);
  const ignorePath = resolve(root, '.gitignore');
  let ignore = ''; try { ignore = await readFile(ignorePath, 'utf8'); } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  const ignored = (path: string) => {
    try { execFileSync('git', ['check-ignore', '--quiet', '--', path], { cwd: root, stdio: 'ignore' }); return true; }
    catch (error: any) { if (error.status === 1) return false; throw new Error('Cannot verify Git ignores local Mainworks credentials'); }
  };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!ignored(name)) await writeFile(ignorePath, `${ignore}${ignore.endsWith('\n') || !ignore ? '' : '\n'}${name}/\n`);
  if (!ignored(name) || !ignored(`${name}/connection.json`)) throw new Error('Local Mainworks credentials must be ignored by Git before saving');
  return directory;
}

/** Read-only breadth-first bounded walk keeping paths and whitelisted manifest/config text. */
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
      const interesting = isInteresting(path);
      if (!interesting && (plain >= scanLimits.plainFilesPerDirectory || seen >= scanLimits.files)) { skipped++; continue; }
      if (!interesting) plain++;
      seen++;
      files.push(path);
      if (isGeneratedWorkflow(path) || !interesting) continue;
      const text = await readScanFile(root, path);
      if (text !== null) contents[path] = text;
    }
  }
  // Depth-first order, as callers have always seen it.
  const segments = new Map(files.map(file => [file, file.split('/')]));
  files.sort((left, right) => {
    const a = segments.get(left)!, b = segments.get(right)!;
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]!.localeCompare(b[i]!);
    return a.length - b.length;
  });
  if (!skipped) return { files, contents };
  process.stderr.write(`Scanned ${seen} entries of this repository; skipped ${skipped} more.\n`);
  return { files, contents, truncated: { seen, skipped } };
}

// --- Stack & CI detection ----------------------------------------------------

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

const triggersPullRequest = (raw: string) => {
  const inline = /^on:\s*\[([^\]]*)\]/m.exec(raw) ?? /^on:\s+(\S.*)$/m.exec(raw);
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
    if (!workflowFile.test(path) || (options.onlyPullRequest && !triggersPullRequest(raw))) continue;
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
        if (cleaned && cleaned !== current) { names.splice(names.indexOf(current), 1); record(cleaned); current = cleaned; }
      }
    }
  }
  return names.slice(0, 10);
}

/** True when no repository-owned workflow runs on pull requests. */
export const hasNoCi = (input: ScanInput) =>
  !Object.entries(input.contents).some(([path, raw]) => workflowFile.test(path) && !isGeneratedWorkflow(path) && triggersPullRequest(raw));

const originBase = (root: string) => {
  try { return execFileSync('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().replace(/^origin\//, '') || 'main'; }
  catch { return 'main'; }
};

/** Under local mode, remove an unedited generated delivery workflow; report drift if edited. */
export async function removeDeliveryWorkflow(root: string, base = originBase(root)): Promise<{ path: string; state: 'removed' | 'drift' } | null> {
  const target = resolve(root, deliveryWorkflowFile);
  let current: string;
  try { current = await readFile(target, 'utf8'); } catch (error: any) { if (error.code === 'ENOENT') return null; throw error; }
  if (current !== renderDeliveryWorkflow(detectStack(await collectScanInput(root)), base).content) return { path: deliveryWorkflowFile, state: 'drift' };
  await rm(target);
  return { path: deliveryWorkflowFile, state: 'removed' };
}

function renderDeliveryWorkflow(stack: Pick<StackDetection, 'name' | 'frameworks' | 'commands'>, base = 'main'): { path: string; content: string } {
  const has = (check: string) => stack.commands.some(command => command.check === check);
  const setup = stack.name === 'node'
    ? `      - uses: actions/setup-node@v4\n        with: { node-version: '24' }\n      - run: if [ -f package-lock.json ]; then npm ci; else npm install; fi`
    : stack.name === 'python'
      ? `      - uses: actions/setup-python@v5\n        with: { python-version: '3.12' }\n      - run: if [ -f requirements.txt ]; then pip install -r requirements.txt; elif [ -f pyproject.toml ]; then pip install -e .; fi${stack.frameworks.includes('pytest') ? ' && pip install pytest' : ''}`
      : '';
  const nothing = (what: string) => `echo "No ${what} step was detected for this repository; replace this line with its ${what} command"`;
  const build = stack.name === 'node'
    ? (['build', 'typecheck', 'lint'].filter(has).map(s => `npm run ${s}`).join(' && ') || nothing('build'))
    : stack.name === 'python' ? 'python -m compileall -q .' : nothing('build');
  const testCommand = stack.name === 'node'
    ? (has('test') ? 'npm test' : nothing('test'))
    : stack.name === 'python' ? (stack.frameworks.includes('pytest') ? 'python -m pytest -q' : 'python -m unittest discover || [ $? -eq 5 ]') : nothing('test');
  const job = (name: string, command: string) => `  ${name}:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n${setup ? `${setup}\n` : ''}      - run: ${command}\n`;
  return {
    path: deliveryWorkflowFile,
    content: [
      'name: Mainworks delivery',
      '# Written by mainworks init --scan --apply because no workflow of this repository ran on pull requests.',
      `# Edit the build and test commands freely (a rerun keeps your edits); ${deliveryGateJob} passes only when both jobs passed.`,
      `on:\n  pull_request:\n  push:\n    branches: [${JSON.stringify(base)}]`,
      'permissions:\n  contents: read',
      'concurrency:\n  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}\n  cancel-in-progress: ${{ github.event_name == \'pull_request\' }}',
      `jobs:\n${job('build', build)}${job('test', testCommand)}  ${deliveryGateJob}:\n    needs: [build, test]\n    if: always()\n    runs-on: ubuntu-latest\n    steps:\n      - run: test "$BUILD" = success && test "$TEST" = success\n        env:\n          BUILD: \${{ needs.build.result }}\n          TEST: \${{ needs.test.result }}\n`,
    ].join('\n'),
  };
}

// --- Deploy target & environment topology ------------------------------------

type DeployTarget = 'railway' | 'vercel' | 'fly' | 'github-pages' | 'container-registry' | 'none';
export interface DeployDetection { target: DeployTarget; evidence: string[]; verification: string; proofName: string }

const deployVerification: Record<DeployTarget, string> = {
  railway: 'Railway deploys each application from git on its own; Mainworks deploys nothing there. Declare each app\'s versionUrl in graphyard.json delivery.applications (an endpoint answering the commit it serves, such as RAILWAY_GIT_COMMIT_SHA); Mainworks observes it and master status names an app that lags main or fails to answer.',
  vercel: 'Inspect the Vercel deployment for the candidate (VERCEL_GIT_COMMIT_SHA in its build metadata or the deployments API) and compare it with the candidate SHA before recording deploy evidence.',
  fly: 'Run fly status (or the releases API) for the application and confirm the active release was built from the candidate SHA before recording deploy evidence.',
  'github-pages': 'Publish a versioned artifact (for example version.json containing the commit SHA) during the Pages build, then fetch it from the deployed site and compare it with the candidate SHA before recording deploy evidence.',
  'container-registry': 'Tag the candidate image with its SHA (and org.opencontainers.image.revision), resolve the pushed digest in the registry, and verify the deployed runtime reports that digest before recording deploy evidence.',
  none: 'No deploy target was detected. Record deploy verification as an explicit manual proof or add a target before treating a merged change as deployed.',
};

const deployResult = (target: DeployTarget, evidence: string[]): DeployDetection => ({
  target, evidence, verification: deployVerification[target], proofName: 'manual:deployed-sha',
});

export function detectDeploy(input: ScanInput, stack: StackDetection, workspaces = discoverWorkspaces(input)): DeployDetection {
  const find = (name: string) => input.files.find(file => file === name || file.startsWith(`${name}.`));
  const platform = (['railway', 'vercel', 'fly'] as const).find(name => find(name));
  if (platform) return deployResult(platform, [find(platform)!]);
  const railway = workspaces.railway.map(entry => entry.file);
  if (railway.length) return deployResult('railway', railway);
  const containerFiles = input.files.some(file => /^Dockerfile(?:\.[^/]*)?$|^(?:docker-)?compose\.ya?ml$/.test(file));
  if (input.files.includes('.nojekyll') || input.files.includes('CNAME') || (stack.name === 'static' && !containerFiles))
    return deployResult('github-pages', [input.files.includes('.nojekyll') ? '.nojekyll' : input.files.includes('CNAME') ? 'CNAME' : 'static site without a server runtime']);
  if (containerFiles) return deployResult('container-registry', [input.files.find(file => /^Dockerfile/.test(file)) ?? 'compose.yaml']);
  return deployResult('none', []);
}

const databaseHint = /postgres|mysql|mongo|redis|cockroach|mariadb|mssql|sqlserver/i;

/** Shared backing data detected in manifests, compose services, or environment examples. */
export function hasSharedDatabase(input: ScanInput): { detected: boolean; evidence: string[] } {
  const evidence: string[] = [];
  const pkg = parseJson(input, 'package.json');
  for (const name of Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies }))
    if (databaseHint.test(name)) evidence.push(`package.json dependency ${name}`);
  for (const manifest of ['requirements.txt', 'requirements-dev.txt'])
    if ((input.contents[manifest] ?? '').split('\n').some(line => databaseHint.test(line) && line.trim() && !line.trim().startsWith('#')))
      evidence.push(`${manifest} requirement`);
  for (const [key, content] of Object.entries(input.contents)) {
    if (/^(?:docker-)?compose\.ya?ml$/.test(key) && databaseHint.test(content)) evidence.push(`${key} service image`);
    else if (key === '.env.example' && /(?:DATABASE|REDIS|POSTGRES|MYSQL|MONGO)[_A-Z]*URL/i.test(content) && databaseHint.test(content)) evidence.push('.env.example connection URL');
  }
  return { detected: evidence.length > 0, evidence: [...new Set(evidence)].slice(0, 5) };
}

export type EnvironmentTopology = 'ephemeral' | 'pooled' | 'partial';

export function environmentTopology(deploy: DeployDetection, database: { detected: boolean; evidence: string[] }): { topology: EnvironmentTopology; declaration: string } {
  if (deploy.target === 'none') return { topology: 'partial', declaration: 'No deploy target was detected, so only CI-level isolation exists today. The operator must add a deploy target or accept that environment verification is partial, and any shared backing service requires declared data isolation between candidates.' };
  if (deploy.target === 'container-registry' && database.detected) return { topology: 'pooled', declaration: `Candidates deploy as isolated containers, but a shared backing datastore was detected (${database.evidence.join(', ')}). Environments are pooled: every candidate must receive isolated data — a per-candidate schema or database seeded from structure only — so concurrent candidates cannot observe each other's state.` };
  return {
    topology: 'ephemeral',
    declaration: deploy.target === 'github-pages'
      ? 'Each candidate deploys to a disposable static target created from its own commit and discarded after review; nothing persists between candidates.'
      : `Each candidate deploys to its own ${deploy.target} environment built from its commit and destroyed after review. Any backing datastore must be a per-candidate copy seeded from structure${database.detected ? ` (a shared ${database.evidence.join(', ')} was detected and must not be reused across candidates)` : ''}, never shared live state.`,
  };
}

// --- Merge gate & delivery policy --------------------------------------------

const fastCheck = /^(?:build|compile|typecheck|type-check|types|tsc|lint|eslint|format(?::check)?|check|test|tests|unit|test:unit|unit-tests?|pytest)$/i;
const longSuite = /e2e|end-to-end|integration|soak|load|stress|perf|benchmark|acceptance|recover|chart|smoke|browser|playwright|cypress|selenium|visual/i;
const notACheck = /watch|^(?:dev|start|serve|preview|prepare|deploy|release|format|clean)(?::|$)|^(?:pre|post)[a-z]/i;
const checkLike = /^(?:build|typecheck|type-check|lint|test|check|e2e|integration|soak)(?::|$)/i;

/** Splits checks into fast pre-merge checks and per-candidate long suites. */
function classifyChecks(input: ScanInput, stack: StackDetection = detectStack(input), prJobs = workflowCheckNames(input, { onlyPullRequest: true })): MergeGate {
  const preMerge: GateCheck[] = [], perCandidate: GateCheck[] = [], seen = new Set<string>();
  const place = (check: string, command: string | null, source: GateCheck['source']) => {
    if (seen.has(check)) return;
    seen.add(check);
    if (longSuite.test(`${check} ${command ?? ''}`)) perCandidate.push({ check, command, source, reason: 'an integration, end-to-end or soak suite: it runs against the pinned candidate SHA' });
    else if (fastCheck.test(check)) preMerge.push({ check, command, source, reason: 'build, typecheck, lint or fast unit check: required on every pull request' });
    else perCandidate.push({ check, command, source, reason: 'not recognisably fast, so it runs per candidate; move it to preMerge in graphyard.json to require it on pull requests' });
  };
  const pkg = parseJson(input, 'package.json');
  if (stack.name === 'node' && pkg && typeof pkg === 'object') {
    for (const [name, body] of Object.entries((pkg.scripts ?? {}) as Record<string, unknown>))
      if (typeof body === 'string' && body && !notACheck.test(name) && (checkLike.test(name) || longSuite.test(name))) place(name, `npm run ${name}`, 'script');
  } else for (const command of stack.commands) place(command.check, command.command, 'script');
  const runs = (pattern: RegExp) => perCandidate.some(entry => pattern.test(`${entry.check} ${entry.command ?? ''}`)) || Object.values(pkg?.scripts ?? {}).some(body => typeof body === 'string' && pattern.test(body));
  if (stack.frameworks.includes('@playwright/test') && !runs(/playwright/)) place('playwright', 'npx playwright test', 'framework');
  if (stack.frameworks.includes('cypress') && !runs(/cypress/)) place('cypress', 'npx cypress run', 'framework');
  for (const job of prJobs) place(job, null, 'workflow');
  return { preMerge: preMerge.slice(0, 20), perCandidate: perCandidate.slice(0, 20) };
}

/** Proposes delivery policy from committed graphyard.json, classified checks, deploy target, and overrides. */
export function proposeDelivery(
  input: ScanInput,
  deploy: DeployDetection,
  stack: StackDetection,
  overrides: { mode?: DeliveryMode; candidateSchedule?: string | null; merger?: string | null } = {},
  workspaces = discoverWorkspaces(input),
  prJobs?: string[],
): DeliveryPolicy {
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
  const mode = overrides.mode ?? committed?.mode ?? (overrides.merger === 'control-plane' ? 'local' : deploy.target === 'none' ? 'per-pr' : 'release-candidate');
  const mergeGate = committed?.mergeGate ?? (() => {
    const classified = classifyChecks(input, stack, prJobs);
    if (!hasNoCi(input) || mode === 'local') return classified;
    return {
      preMerge: [{ check: deliveryGateJob, command: null, source: 'workflow' as const, reason: `Mainworks's generated delivery workflow (${deliveryWorkflowFile}): passes only when its build and test jobs passed` }],
      perCandidate: mode === 'per-pr' ? [] : classified.perCandidate.filter(entry => entry.command),
    };
  })();
  let local = {};
  if (mode === 'local') {
    const detected = detectApplications(input.files, input.contents, stack.commands.find(command => command.check === 'build')?.command ?? null);
    const nodeApplications = workspaces.proposedApplications.filter(application => applicationSchema.safeParse(application).success
      && !detected.applications.some(existing => existing.id === application.id)) as unknown as typeof detected.applications;
    local = { ...localDeliveryDefaults, ...detected, applications: [...detected.applications, ...nodeApplications] };
  }
  const kept = Object.fromEntries((['previews', 'candidateMaxChanges', 'productionVerification', 'applications', 'cases'] as const).filter(key => committed?.[key] !== undefined).map(key => [key, committed![key]]));
  return deliveryPolicySchema.parse({
    mode,
    mergeGate,
    candidateSchedule: overrides.candidateSchedule !== undefined ? overrides.candidateSchedule : committed ? committed.candidateSchedule : defaultCandidateSchedule,
    deploy: committed?.deploy ?? { adapter: 'command', uat: null, production: null },
    ...local, ...kept,
  });
}

/** Human-readable summary of the merge gate split before applying. */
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

// --- Runtimes & setup proposal -----------------------------------------------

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

const proofName = (purpose: 'test' | 'static-analysis' | 'build', check: string) =>
  `${purpose === 'test' ? 'integration' : 'unit'}:${check.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'check'}`;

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
  workspacePackages: z.array(z.object({ name: z.string(), directory: z.string(), scripts: z.record(z.string(), z.string()) }).strict()).optional(),
  railway: z.array(z.object({ app: z.string().nullable(), file: z.string() }).strict()).optional(),
  proposedApplications: z.array(z.object({ id: z.string(), kind: z.literal('node'), directory: z.string(), build: z.string().nullable(), start: z.string() }).strict()).optional(),
  delivery: deliveryPolicySchema.optional(),
}).strict();
export type SetupProposal = z.infer<typeof setupProposalSchema>;

export function buildProposal(input: ScanInput, options: { repository?: string | null; server?: string | null; runtimes?: string[]; credentialDirectory?: string; delivery?: { mode?: DeliveryMode; candidateSchedule?: string | null; merger?: string | null } } = {}): SetupProposal {
  const stack = detectStack(input);
  const workspaces = discoverWorkspaces(input);
  const deploy = detectDeploy(input, stack, workspaces);
  const topology = environmentTopology(deploy, hasSharedDatabase(input));
  const jobs = workflowCheckNames(input), prJobs = workflowCheckNames(input, { onlyPullRequest: true });
  const ci = { system: Object.keys(input.contents).some(path => workflowFile.test(path)) ? 'github-actions' : 'none', jobs };
  const checks = [...new Set([...stack.commands.map(command => command.check), ...(stack.commands.length ? [] : (prJobs.length ? prJobs : jobs))])].slice(0, 12);
  const delivery = proposeDelivery(input, deploy, stack, options.delivery, workspaces, prJobs);
  const policyChecks = hasNoCi(input) ? (delivery.mode === 'local' ? [] : requiredPullRequestChecks(delivery).slice(0, 12))
    : delivery.mode === 'per-pr' ? checks : checks.filter(check => delivery.mergeGate.preMerge.some(entry => entry.check === check));
  const proofs = [
    ...stack.commands.filter(command => command.purpose !== 'build').map(command => ({ name: proofName(command.purpose, command.check), command: command.command, check: command.check })),
    { name: deploy.proofName, command: null, check: null },
  ];
  const repository = options.repository ?? 'unknown';
  const repoSlug = repository.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'repository';
  const runtimes = (options.runtimes ?? []).filter(kind => (agentRuntimes as readonly string[]).includes(kind));
  const credentialDirectory = options.credentialDirectory ?? resolve(configHome(), 'workers');
  const workers = runtimes.slice(0, 2).map((kind, index) => proposedWorkerProfileSchema.parse({
    name: `${kind}-primary`, principal: `worker-${index + 1}`, agentName: suffixedSessionName(repoSlug, kind, String(index + 1)),
    mode: 'launch', kind, credentialFile: resolve(credentialDirectory, `${kind}-primary.token`), agentArgs: [], environment: {},
  }));
  return setupProposalSchema.parse({
    version: 1, repository, server: options.server ?? null,
    stack: { name: stack.name, evidence: stack.evidence, frameworks: stack.frameworks, testLayout: stack.testLayout },
    ci, checks, commands: stack.commands, proofs, deploy, environment: topology,
    policy: { checks: policyChecks, review: true, reviewProvider: 'github',
      evidenceExpectations: 'Automated proofs are submitted only by a trusted producer credential in protected CI, for the exact candidate SHA with executed > 0 and skipped = 0. Manual proofs are inspected and submitted by a separate operator session. Implementation workers never hold producer or admin credentials.' },
    profiles: { workers, reviewer: { provider: 'github', note: 'An independent reviewer session records its verdict on the submitted code.' } },
    githubApp: options.repository && /^[\w.-]+\/[\w.-]+$/.test(options.repository) ? { name: `Mainworks ${repository.replace('/', '-')}`, repository, flow: 'github-setup' } : null,
    ...Object.fromEntries(Object.entries(workspaces).filter(([, list]) => list.length)),
    delivery,
  });
}

/** Stable JSON with recursively sorted keys, so digests do not depend on property order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value as object).sort().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

/** Reuses an existing `mainworks install` for this repository, refusing a conflicting server URL. */
export async function installedOnboarding(root: string, repository: string, url: string | null, configHome?: string) {
  const directory = installDirectory(installIdFor(repository), configHome);
  const record = await readInstallRecord(directory);
  if (!record || record.repository.toLowerCase() !== repository.toLowerCase()) return null;
  const origin = (value: string) => { try { return new URL(value).origin; } catch { return value; } };
  if (url && (!record.url || origin(url) !== origin(record.url))) throw new Error(`mainworks install --apply owns ${repository}'s identities for ${record.url ?? 'its own server'} (${resolve(directory, 'install.json')}), not ${url}. Rerun init --scan --apply with --url ${record.url ?? 'that server'}; init mints no principals for another server beside the install's. Nothing was written in ${root}.`);
  return { directory, url: record.url, githubApp: record.github ? { appId: record.github.appId, slug: record.github.slug } : null };
}

// --- Filing the onboarding change as a work item -----------------------------

export async function onboardingChecks(root: string): Promise<string[] | null> {
  let delivery: unknown;
  try { delivery = JSON.parse(await readFile(resolve(root, 'graphyard.json'), 'utf8'))?.delivery; } catch { return null; }
  const policy = deliveryPolicySchema.safeParse(delivery);
  const checks = policy.success ? [...new Set(requiredPullRequestChecks(policy.data))].slice(0, 30) : [];
  return checks.length ? checks : null;
}

export async function onboardingFirstCase(root: string): Promise<string | null> {
  const names = await readdir(resolve(root, 'e2e/cases')).catch((error: any) => { if (error.code === 'ENOENT') return [] as string[]; throw error; });
  return names.filter(name => name.endsWith('.json')).sort().map(name => name.slice(0, -'.json'.length))[0] ?? null;
}

export interface OnboardingFiling {
  server: string; token: string;
  commit: string; checks: string[] | null;
  caseId: string | null;
  host: string; path: string;
  requestId: string;
}

/** Creates, releases, claims, registers the workspace, and submits the onboarding work item. */
export async function fileOnboardingWork(filing: OnboardingFiling, fetcher: typeof fetch = fetch, now: () => number = Date.now): Promise<{ key: string; id: string }> {
  const call = async (path: string, step: string, body?: unknown) => {
    const response = await fetcher(`${filing.server.replace(/\/+$/, '')}/api/${path}`, {
      method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(60_000),
      headers: body === undefined
        ? { Authorization: `Bearer ${filing.token}` }
        : { Authorization: `Bearer ${filing.token}`, 'Content-Type': 'application/json', 'Idempotency-Key': `${filing.requestId}-${step}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const answer = await response.json().catch(() => null) as any;
    if (!response.ok) throw new Error(`the control plane refused the onboarding item's ${step}: ${String(answer?.error ?? answer?.message ?? response.status).slice(0, 300)}`);
    return answer;
  };
  const created = await call('work', 'create', onboardingWorkRequest(filing.commit, filing.checks, filing.caseId));
  const id = typeof created?.id === 'string' ? created.id : '', key = typeof created?.key === 'string' ? created.key : '';
  if (!id || !key) throw new Error('the control plane named no work item for the onboarding change');
  await call(`work/${id}/ready`, 'ready', {});
  const item = await call(`work/${id}`, 'read');
  if (item?.submission) return { key, id };
  const live = item?.lease && Date.parse(item.lease.expiresAt) > now() ? Number(item.lease.epoch) : null;
  const claim = live === null ? await call(`work/${id}/claim`, `claim-${Number(item?.epoch) || 0}`, {}) : null;
  const epoch = Number(live ?? claim?.lease?.epoch ?? claim?.epoch);
  if (!Number.isSafeInteger(epoch) || epoch <= 0) throw new Error(`claiming ${key} named no epoch`);
  await call(`work/${id}/workspace`, `workspace-${epoch}`, { epoch, host: filing.host, path: filing.path, branch: onboardingBranch });
  await call(`work/${id}/submit`, `submit-${epoch}`, { epoch, head: filing.commit });
  return { key, id };
}
