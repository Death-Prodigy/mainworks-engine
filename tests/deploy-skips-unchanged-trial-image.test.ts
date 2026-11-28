import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { composeAdapter, type AdapterContext } from '../src/install/adapters.js';
import type { Transport } from '../src/install/transport.js';
import { withEnv } from './helpers/env.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const sampleDockerfile = (trialToolVersion: string, serverCmd = 'node dist/server.mjs') => `
ARG GRAPHYARD_VERSION=0.0.0-dev
ARG GRAPHYARD_BUILD_REVISION=unknown

FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
COPY . .
RUN npm run build

FROM node:24-trixie-slim@sha256:${'a'.repeat(64)} AS trial
RUN --mount=from=deps,source=/app/node_modules,target=/opt/browser-dependencies/node_modules echo browsers
RUN npm install --global @openai/codex@${trialToolVersion}
COPY benchmarks/hard-math/oracle/requirements.txt /opt/hard-math-requirements.txt
ARG GRAPHYARD_BUILD_SHA=
LABEL org.opencontainers.image.revision="\${GRAPHYARD_BUILD_SHA}"
USER node

FROM node:24-bookworm-slim
COPY --from=build /app/dist ./dist
CMD ["${serverCmd}"]
`.trimStart();

async function writeRelease(root: string, options: {
  trialToolVersion?: string;
  serverCmd?: string;
  packageLock?: string;
  requirements?: string;
  sourceNote?: string;
} = {}) {
  await mkdir(join(root, 'benchmarks/hard-math/oracle'), { recursive: true });
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'Dockerfile'), sampleDockerfile(options.trialToolVersion ?? '0.166.0', options.serverCmd));
  await writeFile(join(root, 'package.json'), '{"name":"mainworks"}\n');
  await writeFile(join(root, 'package-lock.json'), options.packageLock ?? '{"lockfileVersion":3}\n');
  await writeFile(join(root, 'benchmarks/hard-math/oracle/requirements.txt'), options.requirements ?? 'sympy==1.13.3\n');
  await writeFile(join(root, 'src/server.ts'), `export const note = ${JSON.stringify(options.sourceNote ?? 'v1')};\n`);
}

test('integration:deploy-skips-unchanged-trial-image — two compose provisions with unchanged trial inputs build and load mainworks-trial:local once; changing a trial input builds and loads it once more', async () => {
  const [locks, release1, release2, release3, release4] = await Promise.all([
    temporaryDirectory('gy4169-locks'),
    temporaryDirectory('gy4169-r1'),
    temporaryDirectory('gy4169-r2'),
    temporaryDirectory('gy4169-r3'),
    temporaryDirectory('gy4169-r4'),
  ]);

  await writeRelease(release1, { sourceNote: 'commit-1' });
  // Different server code and server-stage Dockerfile line, same trial inputs.
  await writeRelease(release2, { sourceNote: 'commit-2', serverCmd: 'node dist/server.mjs --fast' });
  // Changed trial Dockerfile target.
  await writeRelease(release3, { trialToolVersion: '0.167.0', sourceNote: 'commit-3' });
  // Changed trial context file (requirements.txt).
  await writeRelease(release4, { trialToolVersion: '0.167.0', requirements: 'sympy==1.14.0\n', sourceNote: 'commit-4' });

  const images = new Map<string, Record<string, string>>();
  const stagedArchives = new Map<string, { tag: string; labels: Record<string, string> }>();
  let trialBuilds = 0;
  let trialLoads = 0;
  let serverBuilds = 0;

  const transport: Transport = {
    description: 'stand-in docker for trial-image skip proof',
    async exec(program, args) {
      if (program === 'mktemp') return { stdout: `${await temporaryDirectory('gy4169-archive')}\n`, stderr: '', code: 0 };
      if (program === 'rm') return { stdout: '', stderr: '', code: 0 };
      if (program === 'docker') {
        if (args[0] === 'image' && args[1] === 'inspect') {
          const target = args.at(-1)!;
          const labels = images.get(target);
          if (!labels) return { stdout: '', stderr: `No such image: ${target}`, code: 1 };
          const formatIndex = args.indexOf('--format');
          if (formatIndex >= 0) {
            const format = args[formatIndex + 1] ?? '';
            const match = format.match(/\.Config\.Labels\s+"([^"]+)"/);
            if (match) return { stdout: `${labels[match[1]!] ?? '<no value>'}\n`, stderr: '', code: 0 };
          }
          return { stdout: `${target}\n`, stderr: '', code: 0 };
        }
        if (args[0] === 'buildx' && args[1] === 'inspect') return { stdout: '', stderr: '', code: 0 };
        if (args[0] === 'buildx' && args[1] === 'build') {
          trialBuilds += 1;
          const tag = args[args.indexOf('--tag') + 1]!;
          const output = args[args.indexOf('--output') + 1]!;
          const archive = output.replace(/^type=docker,dest=/, '');
          const labels: Record<string, string> = {};
          for (let index = 0; index < args.length; index++) {
            if (args[index] === '--label' && args[index + 1]) {
              const eq = args[index + 1]!.indexOf('=');
              if (eq > 0) labels[args[index + 1]!.slice(0, eq)] = args[index + 1]!.slice(eq + 1);
            }
          }
          stagedArchives.set(archive, { tag, labels });
          return { stdout: '', stderr: '', code: 0 };
        }
        if (args[0] === 'load' && args[1] === '--input') {
          trialLoads += 1;
          const loaded = stagedArchives.get(args[2]!);
          assert.ok(loaded, 'docker load must receive an archive exported by buildx build');
          images.set(loaded.tag, loaded.labels);
          return { stdout: '', stderr: '', code: 0 };
        }
        if (args[0] === 'build') {
          serverBuilds += 1;
          const tag = args[args.indexOf('--tag') + 1]!;
          images.set(tag, {});
          return { stdout: '', stderr: '', code: 0 };
        }
      }
      return { stdout: '', stderr: '', code: 0 };
    },
    async putFile() {},
  };

  await withEnv({ MAINWORKS_LOCK_ROOT: locks }, async () => {
    await composeAdapter.provision({ sourceRoot: release1, image: 'mainworks-local:111111111111', transport } as AdapterContext, {} as never);
    assert.equal(trialBuilds, 1, 'first deploy builds the trial image once');
    assert.equal(trialLoads, 1, 'first deploy loads the trial image once');
    assert.equal(serverBuilds, 1, 'first deploy builds the server image');

    // Second deploy: new server commit and server-stage Dockerfile change, same trial inputs.
    await composeAdapter.provision({ sourceRoot: release2, image: 'mainworks-local:222222222222', transport } as AdapterContext, {} as never);
    assert.equal(trialBuilds, 1, 'second deploy with unchanged trial inputs skips the trial image build');
    assert.equal(trialLoads, 1, 'second deploy with unchanged trial inputs skips docker load');
    assert.equal(serverBuilds, 2, 'second deploy still builds the new server image');

    // Third deploy: Dockerfile trial target changed -> rebuilds and reloads once.
    await composeAdapter.provision({ sourceRoot: release3, image: 'mainworks-local:333333333333', transport } as AdapterContext, {} as never);
    assert.equal(trialBuilds, 2, 'editing the Dockerfile trial target rebuilds the trial image once');
    assert.equal(trialLoads, 2, 'editing the Dockerfile trial target reloads the trial image once');

    // Fourth deploy: trial context file changed -> rebuilds and reloads once.
    await composeAdapter.provision({ sourceRoot: release4, image: 'mainworks-local:444444444444', transport } as AdapterContext, {} as never);
    assert.equal(trialBuilds, 3, 'editing a trial context file rebuilds the trial image once');
    assert.equal(trialLoads, 3, 'editing a trial context file reloads the trial image once');
  });
});
