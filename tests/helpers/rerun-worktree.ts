import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporaryDirectory } from './temp-dirs.js';
import type { CliContext } from '../../src/cli/context.js';

// GY-4464: the one way a complete-rerun test builds the worktree its pre-submit rerun runs in. The
// stub runner's prelude records each run's files to `rerun.log`, counts earlier runs as `prior`, and
// gives the body `fail(cases)`, which prints the cases in node's failing-tests shape and exits 1.
const prelude = `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const files = process.argv.slice(2);
const prior = existsSync('rerun.log') ? readFileSync('rerun.log', 'utf8').split('\\n').filter(Boolean).length : 0;
appendFileSync('rerun.log', JSON.stringify(files) + '\\n');
const fail = (cases) => {
  const title = c => '✖ ' + c.case + ' (' + c.durationMs + 'ms)';
  console.log([...cases.map(title), '', '✖ failing tests:', '', ...cases.flatMap(c => ['test at ' + c.file + ':' + c.line + ':5', title(c), '  Error: the run failed this case'])].join('\\n'));
  process.exit(1);
};
`;

/** A worktree holding `files`; `npm test` runs the stub runner with `runner` as its body, or with none every file under tests/ through node's runner. */
export async function rerunWorktree(prefix: string, runner?: string, files: Record<string, string> = {}) {
  const root = await temporaryDirectory(prefix);
  const test = runner === undefined ? 'node --test tests/' : 'node --import tsx tests/helpers/run-tests.ts';
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fixture', private: true, type: 'module', scripts: { test } }));
  await symlink(fileURLToPath(new URL('../../', import.meta.resolve('tsx'))), join(root, 'node_modules'));
  for (const [file, text] of Object.entries({ '.gitignore': 'node_modules\n', ...runner === undefined ? {} : { 'tests/helpers/run-tests.ts': prelude + runner }, ...files })) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text);
  }
  return root;
}

/** Empty files at `paths`, as a worktree a trial failed on holds the files its refusal names. */
export const emptyFiles = (paths: string[]) => Object.fromEntries(paths.map(path => [path, '']));

/** The trial's merge refusal for `reason`, on a head the worktree does not hold. */
export const refused = (reason: string, baseTip?: string) => ({ state: 'refused', head: 'b'.repeat(40), ...baseTip && { baseTip }, refusal: { kind: 'merge', reason } });

/** The file arguments of each run the stub runner recorded, in order. */
export const reruns = async (root: string) => (await readFile(join(root, 'rerun.log'), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);

/** The context of `complete 1 --head a…` run in `root`, recording each API call to `calls`. */
export const completeContext = (root: string, calls: { path: string; body: unknown }[], head = 'a'.repeat(40)) => ({
  args: ['1', '--head', head],
  api: async (path: string, body: unknown) => { calls.push({ path, body }); return { key: 'GY-1', submission: { epoch: 1, head } }; },
  print: () => undefined, repositoryRoot: () => root,
}) as unknown as CliContext;
