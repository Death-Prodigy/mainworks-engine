import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// GY-4011: README.md carries the multi-machine section word for word and stays word-neutral
// against the 846-word baseline (within the 850-word README budget).
const root = new URL('..', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');

const expectedClusterSection = `## Run Mainworks on several machines

Mainworks runs one coordinator per project. The heavy work, building, testing and reviewing, goes to any machine you add, so more machines means more changes at once.

1. Put your machines in one Tailscale tailnet.
2. From the coordinator, add each machine. It asks for that machine's sudo password once.

   \`\`\`sh
   mainworks host add you@build-1
   \`\`\`

3. Let it run builders as well as tests:

   \`\`\`sh
   mainworks host sessions gy-compute@build-1:2222 3
   \`\`\`

4. Running another project on the same machines? Share them, then add them from that project's coordinator. No sudo needed.

   \`\`\`sh
   mainworks host share build-1 "$(cat other-project-key.pub)"
   \`\`\`

Each project gets a fair share of every machine. A machine that goes away or runs hot is skipped until it is back.

To keep coordinators from reaching anything but the build machines, tag them in your tailnet policy:

\`\`\`json
{ "src": ["tag:mainworks-server"], "dst": ["build-1", "build-2"], "ip": ["tcp:2222"] }
\`\`\``;

test('unit:docs-budget — README.md carries the multi-machine section word for word and stays word-neutral', () => {
  const readme = read('README.md');
  assert.ok(readme.includes(expectedClusterSection), 'README.md contains the multi-machine section word for word');
  const words = readme.trim().split(/\s+/).length;
  assert.ok(words <= 846, `README.md is word-neutral (<= 846 words, got ${words})`);
});
