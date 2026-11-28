import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configuredGeneratedFiles, parseGeneratedFiles } from '../src/generated-files.js';
import { generatedFilesAssignment, generatedFilesVariable } from '../src/install/generated-files.js';
import { applyProposal, scanProposal } from '../src/repository-setup.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-77 AC-1 / AC-2: the installers derive GRAPHYARD_GENERATED_FILES from the managed
// repository's generated-file manifest and set it beside GRAPHYARD_PRINCIPALS, and the documented
// command yields a value the server parses while an unparseable one refuses start-up.

const repository = fileURLToPath(new URL('..', import.meta.url));

const manifestScript = `#!/usr/bin/env node
const generated = ['docs/index.md', 'docs/list.md'];
if (process.argv.includes('--list')) { console.log(generated.join(',')); process.exit(0); }
if (process.argv.includes('--manifest')) { console.log(JSON.stringify({ generated, regenerate: 'node scripts/check-docs.mjs --write' })); process.exit(0); }
process.exit(1);
`;

// The real predecessor of the manifest script: it does not know `--list`, so the flag falls
// through to the full docs check, which exits 0 and prints a sentence — never a path list.
const predecessorScript = `#!/usr/bin/env node
const generated = ['docs/index.md', 'docs/list.md'];
if (process.argv.includes('--manifest')) { console.log(JSON.stringify({ generated, regenerate: 'node scripts/check-docs.mjs --write' })); process.exit(0); }
console.log('Checked 12 Markdown files; all relative links, anchors and generated indexes resolve.');
`;

const ordersApi = {
  'package.json': JSON.stringify({ name: 'orders-api', scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' }, devDependencies: { vitest: '1.0.0' } }),
  'tests/api.test.ts': 'import { test } from "vitest";\ntest.todo("orders");\n',
};

async function fixtureRepo(files: Record<string, string> = {}) {
  const root = await temporaryDirectory('generated-files');
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:owner/repo.git'], { cwd: root });
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

test('unit:generated-files-parse — the server parses exactly the comma-separated lists installers set', () => {
  assert.deepEqual(parseGeneratedFiles('docs/protocol.md,docs/README.md'), ['docs/protocol.md', 'docs/README.md']);
  assert.deepEqual(parseGeneratedFiles(' docs/protocol.md ,\tdocs/README.md , docs/protocol.md '), ['docs/protocol.md', 'docs/README.md']);
  assert.deepEqual(parseGeneratedFiles(undefined), []);
  assert.deepEqual(parseGeneratedFiles(''), []);
  // The raw manifest JSON an operator once pasted into the variable is refused, not silently
  // accepted, and so is every value that is not a list of exact repository-relative files.
  for (const value of ['{"generated":["docs/README.md"]}', '/docs/README.md', 'docs/*.md', 'docs/../README.md', 'docs\\README.md', 'docs//x.md', 'docs/./x.md', 'docs/x?.md'])
    assert.throws(() => parseGeneratedFiles(value), /GRAPHYARD_GENERATED_FILES names exact repository-relative files/, value);
  assert.deepEqual(configuredGeneratedFiles({ GRAPHYARD_GENERATED_FILES: 'docs/a.md,docs/b.md' }), ['docs/a.md', 'docs/b.md']);
  assert.throws(() => configuredGeneratedFiles({ GRAPHYARD_GENERATED_FILES: '{"generated":[]}' }), /GRAPHYARD_GENERATED_FILES names exact repository-relative files/);
});

test('integration:generated-files-setup — the documented command prints the value the server parses', async () => {
  const fixture = await fixtureRepo({ 'scripts/check-docs.mjs': manifestScript });
  const run = (args: string[]) => execFileSync(process.execPath, ['scripts/check-docs.mjs', ...args], { cwd: fixture, encoding: 'utf8' });
  const listed = run(['--list']).trim();
  assert.equal(listed, 'docs/index.md,docs/list.md');
  assert.deepEqual(parseGeneratedFiles(listed), JSON.parse(run(['--manifest'])).generated, 'the --list form and the manifest JSON declare the same files');
  assert.equal(generatedFilesAssignment(fixture)?.line, 'GRAPHYARD_GENERATED_FILES=docs/index.md,docs/list.md');
  // Mainworks's own repository generates no documentation, so its installer sets nothing (GY-3109).
  assert.equal(generatedFilesAssignment(repository), null);
});

test('integration:generated-files-setup — installers derive the assignment from a repository manifest', async () => {
  const withManifest = await fixtureRepo({ 'scripts/check-docs.mjs': manifestScript });
  assert.deepEqual(generatedFilesAssignment(withManifest), { variable: generatedFilesVariable, files: ['docs/index.md', 'docs/list.md'], value: 'docs/index.md,docs/list.md', line: 'GRAPHYARD_GENERATED_FILES=docs/index.md,docs/list.md' });
  const without = await fixtureRepo();
  assert.equal(generatedFilesAssignment(without), null);
  // A manifest that fails, or prints a value the server would refuse, is named loudly.
  const failing = await fixtureRepo({ 'scripts/check-docs.mjs': 'process.exit(3)\n' });
  assert.throws(() => generatedFilesAssignment(failing), /generated-file manifest failed/);
  const lying = await fixtureRepo({ 'scripts/check-docs.mjs': 'console.log("/abs,x/**");\n' });
  assert.throws(() => generatedFilesAssignment(lying), /GRAPHYARD_GENERATED_FILES names exact repository-relative files/);
  const jsonOnly = await fixtureRepo({ 'scripts/check-docs.mjs': 'if (process.argv.includes("--manifest")) console.log(JSON.stringify({ generated: ["docs/a.md"], regenerate: "node scripts/check-docs.mjs --write" })); else process.exit(1);\n' });
  assert.equal(generatedFilesAssignment(jsonOnly)?.value, 'docs/a.md', 'a script that predates --list is read through its manifest JSON');
  // A script that predates --list ignores the flag and still exits 0 with prose on stdout, so
  // the exit code cannot decide: the manifest JSON is the declaration of record and wins, and
  // the prose is never taken as the list.
  const predecessor = await fixtureRepo({ 'scripts/check-docs.mjs': predecessorScript });
  const derived = generatedFilesAssignment(predecessor);
  assert.equal(derived?.value, 'docs/index.md,docs/list.md', 'the manifest JSON wins over the full-check prose the script printed for --list');
  assert.ok(!derived!.value.includes('Checked'), 'the full-check sentence is not mistaken for the manifest');
  // The prose is also not accepted when no manifest JSON can back it: the derivation refuses.
  const proseOnly = await fixtureRepo({ 'scripts/check-docs.mjs': `if (process.argv.includes('--manifest')) process.exit(7);\nconsole.log('Checked 12 Markdown files; all relative links, anchors and generated indexes resolve.');\n` });
  assert.throws(() => generatedFilesAssignment(proseOnly), /generated-file manifest failed/);
  // A manifest that declares an empty set declares nothing to exempt; it is not a failure.
  const empty = await fixtureRepo({ 'scripts/check-docs.mjs': `if (process.argv.includes('--list')) { console.log(''); process.exit(0); }\nif (process.argv.includes('--manifest')) { console.log(JSON.stringify({ generated: [], regenerate: 'node scripts/check-docs.mjs --write' })); process.exit(0); }\nprocess.exit(1);\n` });
  assert.equal(generatedFilesAssignment(empty), null);
  // A script that predates --manifest declares through a well-formed --list line alone.
  const listOnly = await fixtureRepo({ 'scripts/check-docs.mjs': `if (process.argv.includes('--list')) console.log('docs/a.md,docs/b.md'); else process.exit(9);\n` });
  assert.equal(generatedFilesAssignment(listOnly)?.value, 'docs/a.md,docs/b.md');
});

test('integration:generated-files-setup — init --scan --apply reports the derived line and leaves provisioning to install', async () => {
  const dependencies = { url: 'https://graphyard.example', now: () => new Date('2030-01-01T00:00:00Z') };
  const declared = await fixtureRepo({ ...ordersApi, 'scripts/check-docs.mjs': manifestScript });
  const proposal = await scanProposal(declared, { url: 'https://graphyard.example', runtimes: [] });
  const result = await applyProposal(declared, proposal, dependencies);
  assert.equal(result.generatedFiles, 'GRAPHYARD_GENERATED_FILES=docs/index.md,docs/list.md');
  assert.match(result.next, /Run mainworks install --apply/);
  const undeclared = await fixtureRepo(ordersApi);
  const undeclaredProposal = await scanProposal(undeclared, { url: 'https://graphyard.example', runtimes: [] });
  const undeclaredResult = await applyProposal(undeclared, undeclaredProposal, dependencies);
  assert.equal(undeclaredResult.generatedFiles, null);
  assert.match(undeclaredResult.next, /Run mainworks install --apply/);
});

test('integration:generated-files-setup — the server refuses an unparseable value at start-up and reports the deployed one', async () => {
  const child = spawnSync(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: repository, encoding: 'utf8', timeout: 60_000,
    env: { ...process.env, GRAPHYARD_GENERATED_FILES: '{"generated":["docs/README.md"]}' },
  });
  assert.notEqual(child.status, 0, 'start-up refuses an unparseable declaration');
  assert.match(`${child.stderr}`, /GRAPHYARD_GENERATED_FILES names exact repository-relative files/);
  // The process entry augments the deployed-variables record the status route reports with the
  // configured value, and parses the declaration before anything else starts.
  const main = await readFile(new URL('../src/server/main.ts', import.meta.url), 'utf8');
  assert.match(main, /const generatedFiles = configuredGeneratedFiles\(\);/);
  assert.match(main, /delegationLimits\.deployed\[generatedFilesVariable\] = setting\('GENERATED_FILES'\)/);
  const setup = await readFile(new URL('../src/repository-setup.ts', import.meta.url), 'utf8');
  assert.match(setup, /generatedFilesAssignment\(root\)/);
});

