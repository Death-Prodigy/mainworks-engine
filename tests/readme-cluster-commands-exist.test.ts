import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// GY-4011: every CLI command in README.md's multi-machine section exists in `mainworks host --help`
// with matching arguments.
const root = fileURLToPath(new URL('..', import.meta.url));
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

/** Split a shell command line into tokens, keeping double-quoted strings as one argument. */
function splitShellArgs(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map(match => match[1] ?? match[2]!);
}

test('unit:readme-cluster-commands-exist — every command in the multi-machine README section exists in the CLI with those arguments', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const afterHeading = readme.split('\n## Run Mainworks on several machines\n')[1];
  assert.ok(afterHeading, 'README.md has a "Run Mainworks on several machines" section');
  const section = afterHeading.split('\n## ')[0]!;

  const commands = [...section.matchAll(/```sh\n([^`]+)```/g)]
    .flatMap(match => match[1]!.trim().split('\n'))
    .map(line => line.trim())
    .filter(Boolean);
  assert.ok(commands.length >= 3, `expected at least 3 commands in the section, got ${commands.length}`);

  const help = execFileSync(process.execPath, ['--import', 'tsx', cli, 'host', '--help'], { cwd: root, encoding: 'utf8' });
  const signatures = new Map<string, string[][]>();
  for (const line of help.split('\n')) {
    const match = line.match(/^\s+host ([a-z-]+)((?:\s+\S+)*?)(?:\s{2,}.*)?$/);
    if (!match) continue;
    const subcommand = match[1]!;
    const params = match[2]!.trim() ? match[2]!.trim().split(/\s+/) : [];
    const list = signatures.get(subcommand) ?? [];
    list.push(params);
    signatures.set(subcommand, list);
  }

  const seen = new Set<string>();
  for (const raw of commands) {
    const [program, group, subcommand, ...args] = splitShellArgs(raw);
    assert.equal(program, 'mainworks', `command invokes mainworks: ${raw}`);
    assert.equal(group, 'host', `command invokes mainworks host: ${raw}`);
    assert.ok(subcommand, `command names a host subcommand: ${raw}`);
    seen.add(`host ${subcommand}`);

    const forms = signatures.get(subcommand);
    assert.ok(forms && forms.length > 0, `CLI host --help advertises "host ${subcommand}"`);
    const matchingForm = forms.find(params => {
      if (params.length !== args.length) return false;
      return params.every((param, index) => {
        const arg = args[index]!;
        if (param === 'N') return /^\d+$/.test(arg);
        if (param.includes('@')) return arg.includes('@');
        return arg.length > 0;
      });
    });
    assert.ok(matchingForm, `CLI host ${subcommand} accepts arguments [${args.join(', ')}] (help forms: ${forms.map(f => f.join(' ')).join(' | ')})`);
  }

  for (const required of ['host add', 'host sessions', 'host share']) {
    assert.ok(seen.has(required), `section documents "${required}"`);
  }
});
