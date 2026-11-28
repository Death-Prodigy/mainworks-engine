import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { CaretakerRequest } from '../master/caretaker-prompt.js';
import { readFile } from 'node:fs/promises';
import type { Principal, ProofAuthority } from '../model.js';
import { defineCommands } from './registry.js';
import { setting } from '../setting.js';

/** Reading work: control-plane status, the ledger, diagnosis, creation and history. */
export const workCommands = defineCommands([
  {
    name: 'status',
    scope: 'work',
    help: ['  status [GY-N]                Control-plane or work status'],
    unscoped: async ({ api, print }) => print(await api('status')),
    // The risk class of the merge delta reads beside the lane (GY-1521), computed here, never stored; the merge in flight names its step and elapsed time the same way (GY-2963).
    run: async ({ print }, work) => {
      const [{ withRisk }, { withMergePipeline }, { holdNotice }] = await Promise.all([
        import('../model-boundary/risk-class.js'), import('../pipeline-speed.js'), import('../model/next-action.js'),
      ]);
      const notice = holdNotice(work);
      const enriched = withRisk(withMergePipeline(work));
      return print(notice ? { ...enriched, holdNotice: notice } : enriched);
    },
  },
  {
    name: 'diagnose',
    help: ['  diagnose GY-N                Explain blockers, overlap and required proof'],
    async run({ id, api, print }) {
      const [{ wholeDocument }, { inheritedObligations, proofAuthority }, { diagnose, fileConflicts, proofAuthorization, proofPreview }] = await Promise.all([
        import('../model/work-summary.js'), import('../model.js'), import('../coordination.js'),
      ]);
      const snapshot = await api('work-snapshot'), listed = snapshot.work.find((w: any) => w.id === id || w.key === id);
      if (!listed) throw new Error(`Unknown work item ${id}`);
      // A settled delivery is a summary in the snapshot (GY-422); its diagnosis reads the whole document.
      const item = await wholeDocument(listed, api);
      // A required proof nobody is authorized to produce can never be satisfied; report it
      // alongside the other blockers rather than leaving it to be discovered at acceptance.
      let authorities: ProofAuthority[] = [];
      try { authorities = ((await api('principals')).principals ?? []).map((principal: Principal) => proofAuthority(principal)); } catch { /* reported as unknown authority below */ }
      const authorization = proofAuthorization(item, authorities, snapshot.work);
      return print({ key: item.key, observedAt: snapshot.now, diagnostics: diagnose(item, snapshot.work, Date.parse(snapshot.now), snapshot.jobs), overlaps: fileConflicts(item, snapshot.work), proofs: proofPreview(item, snapshot.work, new Date(snapshot.now)), obligations: inheritedObligations(item, snapshot.work),
        proofAuthority: authorization, proofGaps: authorization.filter(entry => !entry.producers.length).map(entry => entry.proof) });
    },
  },
  {
    name: 'obligations',
    help: ['  obligations                  List every deferred bootstrap proof still owed and who inherits it'],
    run: async ({ api, print }) => {
      const { obligationLedger } = await import('../coordination.js');
      return print(obligationLedger((await api('work-snapshot')).work));
    },
  },
  {
    name: 'list',
    help: ['  list | next                  List all work / claimable work'],
    run: async ({ api, print }) => print((await api('work-snapshot')).work),
  },
  {
    name: 'next',
    help: [],
    async run({ api, print }) {
      const { resourceConflicts } = await import('../coordination.js');
      const snapshot = await api('work-snapshot'); const items = snapshot.work;
      return print(items.filter((w: any) => w.stage !== 'done' && w.ready && !w.blocker && (!w.submission || w.reworkRequested) && (!w.lease || Date.parse(w.lease.expiresAt) <= Date.parse(snapshot.now)) && !resourceConflicts(w, items, Date.parse(snapshot.now)).length && w.dependencies.every((d: string) => items.some((x: any) => x.id === d && x.stage === 'done'))).sort((a: any, b: any) => a.priority - b.priority));
    },
  },
  {
    name: 'create',
    help: ['  create path/to/work.json      Create work: "why" and "simplest" first, one sentence each, then criteria'],
    run: async ({ id, api, print }) => print(await api('work', JSON.parse(await readFile(id!, 'utf8')))),
  },
  {
    // GY-3344: how a reporter (another install's Master) reaches this install's Master, and reads its replies.
    name: 'message',
    help: ['  message TEXT                 Message this install\'s Lead; lead status shows it until it replies'],
    run: async ({ id, args, api, print }) => {
      const text = [id, ...args].filter(Boolean).join(' ').trim();
      if (!text) throw new Error('Use message TEXT');
      return print(await api('master/messages', { text }));
    },
  },
  {
    // GY-3593: the caretaker's own commands, on its own token (GRAPHYARD_TOKEN_FILE). A restart or a
    // dispatch is a request beside that token; the loop serves it, with its own identity, when the run ends.
    name: 'caretaker',
    help: ['  caretaker report FILE|-       Save the caretaker run\'s report (at most 12 lines: checked:, fixed:, filed:, needs the owner:)',
      '  caretaker registry [account probe NAME | account quota NAME STATE --reason TEXT]  Read the fleet, probe an account, or correct its quota mark',
      '  caretaker restart REASON | dispatch GY-N PROFILE  Ask the loop to restart when this run ends, or dispatch an item immediately'],
    run: async ({ id, args, api, print }) => {
      if (id === 'report' && args[0]) {
        const text = args[0] === '-' ? readFileSync(0, 'utf8') : readFileSync(args[0], 'utf8');
        return print(await api('caretaker/reports', { lines: text.split('\n').map(line => line.trim()).filter(Boolean) }));
      }
      if (id === 'registry') {
        if (args[0] === 'account' && args[1] === 'probe') {
          const name = args[2];
          if (!name) throw new Error('Use caretaker registry account probe NAME');
          const probeUrl = setting('CARETAKER_PROBE_URL');
          if (!probeUrl) throw new Error('caretaker registry account probe NAME is only available inside a caretaker run');
          const tokenFile = setting('TOKEN_FILE');
          const token = tokenFile ? readFileSync(tokenFile, 'utf8').trim() : setting('TOKEN')?.trim();
          if (!token) throw new Error('caretaker registry account probe NAME needs GRAPHYARD_TOKEN_FILE');
          const response = await fetch(`${probeUrl}/probe`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ account: name }),
          });
          const body = await response.json() as any;
          if (!response.ok) throw new Error(body?.error ?? `probe failed (${response.status})`);
          return print(body);
        }
        const { registryCommand } = await import('./master-registry.js');
        return print(await registryCommand({ hostId: setting('HOST_ID') ?? '' }, args, { read: path => api(path), write: (path, data) => api(path, data) }));
      }
      const reason = args.join(' ').trim(), [key, profile] = args;
      if (id === 'dispatch' && key && profile && setting('CARETAKER_PROBE_URL')) {
        const probeUrl = setting('CARETAKER_PROBE_URL')!;
        const tokenFile = setting('TOKEN_FILE');
        const token = tokenFile ? readFileSync(tokenFile, 'utf8').trim() : setting('TOKEN')?.trim();
        if (!token) throw new Error('caretaker dispatch GY-N PROFILE needs GRAPHYARD_TOKEN_FILE');
        const response = await fetch(`${probeUrl}/dispatch`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ key, profile }),
        });
        const body = await response.json() as any;
        if (!response.ok) throw new Error(body?.error ?? body?.refused ?? `dispatch refused (${response.status})`);
        return print(body);
      }
      if ((id === 'restart' && reason || id === 'dispatch' && key && profile) && setting('TOKEN_FILE')) {
        const { caretakerRequestsFile } = await import('../master/caretaker-prompt.js');
        const file = caretakerRequestsFile(setting('TOKEN_FILE')!);
        const requests: CaretakerRequest[] = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
        requests.push(id === 'restart' ? { command: 'restart', reason } : { command: 'dispatch', key: key!, profile: profile! });
        writeFileSync(file, JSON.stringify(requests), { mode: 0o600 });
        return print({ requested: requests.at(-1), detail: 'the loop serves it when this caretaker run ends' });
      }
      throw new Error('Use caretaker report FILE|-, caretaker registry …, caretaker restart REASON or caretaker dispatch GY-N PROFILE (a run with GRAPHYARD_TOKEN_FILE)');
    },
  },
  {
    name: 'messages',
    help: ['  messages                     Your messages to this install\'s Lead, with its replies'],
    run: async ({ api, print }) => print(await api('master/messages')),
  },
  {
    name: 'handoff',
    help: ['  handoff GY-N                 Show assigned workspace and supervisor command'],
    async run(context) {
      const { id, api, print } = context;
      const [snapshot, status] = await Promise.all([api('work-snapshot'), api('status')]);
      const work = snapshot.work.find((w: any) => w.id === id || w.key === id);
      if (!work) throw new Error(`Unknown work item ${id}`);
      const { handoff } = await import('../repository-setup.js');
      return print(handoff(work, { ...status, now: snapshot.now }, context.individualHostId(), await context.activeCliPath()));
    },
  },
  {
    name: 'events',
    scope: 'work',
    help: [
      '  events                       Read the latest rows of the whole ledger',
      '  events GY-N [--kind K[,K]] [--since ISO] [--until ISO] [--order asc|desc]',
      '        [--limit N] [--cursor SEQ] [--payload full|details|stage|none] [--routine] [--all]',
      '                               Read an item\'s immutable history. Routine rows (github.observed,',
      '                               heartbeat) are summarised as counts with their first and',
      '                               last instants instead of filling the page; --routine returns',
      '                               them, and --all follows the cursor to the end of the range,',
      '                               so an item of any age can be read in full',
    ],
    unscoped: async ({ api, print }) => print(await api('events?payload=details')),
    async run({ api, print, args }, work) {
      const { eventHistoryLimits, parseEventHistoryFlags } = await import('../events-history.js');
      const { params, all } = parseEventHistoryFlags(args);
      params.set('work', work.id);
      params.set('view', 'history');
      // The command reads history, not document snapshots: every event payload embeds the whole
      // work document, which is unreadable at page scale and is what `--payload full` is for.
      if (!params.has('payload')) params.set('payload', 'details');
      const page = await api(`events?${params}`);
      if (!all) return print(page);
      // The whole range, one bounded page at a time, as one reconstruction.
      const events = [...page.events];
      let last = page, pages = 1;
      // The routine summary covers the whole filtered range and came with the first page; the
      // pages after it ask for the cursor alone rather than the same aggregate again.
      params.set('view', 'page');
      while (last.page.nextCursor && pages < eventHistoryLimits.pages) {
        params.set('cursor', last.page.nextCursor);
        last = await api(`events?${params}`);
        events.push(...last.events);
        pages++;
      }
      return print({ ...last, events, routine: page.routine,
        page: { ...last.page, returned: events.length, pages, pageLimit: eventHistoryLimits.pages,
          firstSeq: page.page.firstSeq, firstAt: page.page.firstAt,
          complete: !last.page.hasMore, hasMore: last.page.hasMore } });
    },
  },
]);
