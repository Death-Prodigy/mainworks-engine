import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';

test('unit:e2e-host-shim-run-cleanup-race-pinned — the cleanup injector tolerates another remover but still reports other errors', async () => {
  const runs = await temporaryDirectory('cleanup-injector-race');
  const vanished = join(runs, 'trial-vanished');
  const source = await readFile(new URL('./host-shim-run-cleanup-race.test.ts', import.meta.url), 'utf8');
  const preamble = /preamble='([\s\S]*?)'\n/.exec(source)?.[1];
  assert.ok(preamble, 'execute the diagnostic injector installed by the host fixture');
  for (const failure of ['missing', 'permission']) {
    await mkdir(vanished);
    await writeFile(join(vanished, 'payload'), 'old run');
    const result: SpawnSyncReturns<string> = spawnSync('python3', ['-I', '-c', preamble + `
import sys
original_isdir = _os.path.isdir
def competing_remover(path):
    present = original_isdir(path)
    if present and sys.argv[2] == 'missing':
        _shutil.rmtree(path)
    return present
_os.path.isdir = competing_remover
if sys.argv[2] == 'permission':
    def denied(path):
        raise PermissionError('cleanup denied')
    _shutil.rmtree = denied
entries = _os.listdir(sys.argv[1])
assert 'trial-vanished' in entries
assert not _os.path.exists(_os.path.join(sys.argv[1], 'trial-vanished'))
`, runs, failure], { encoding: 'utf8' });
    if (failure === 'missing') {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(vanished), false);
    } else {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /PermissionError: cleanup denied/);
      assert.equal(existsSync(join(vanished, 'payload')), true);
    }
  }
});
