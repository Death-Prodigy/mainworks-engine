/**
 * The digest of every generation's table definitions, oldest first (GY-1961): generation N's
 * migration had digest `schemaGenerations[N]`; generations recorded before the lineage are null.
 * Every change to a table's DDL appends its digest here, so any DDL change is a newer generation
 * and a release refuses a database a newer definition migrated instead of re-applying its own
 * older DDL. `tests/schema-generation-guard.test.ts` fails, naming the digest to append, when
 * the code's definitions are not the newest entry. A generation also covers what a backup must
 * carry: backups record the generation they were taken at, so a restore into older code refuses.
 */
export const schemaGenerations: readonly (string | null)[] = [
  null, null, null, null,
  'sha256:59c9d79237ce1c121a492cbe90295cf29ccc925aa0e5b22e327b5503a4ac6e11',
  // GY-2010: the GitHub response cache, charge ledger and webhook receipt tables left the registry; existing databases keep them, unread.
  'sha256:bc04377e454f8a3c4945201349fd3c9d498e41ae9738b5e8ed59b99e9c7d3ee8',
  // GY-1984: the executor presence table left the registry with the executor fleet; existing databases keep it, unread.
  'sha256:34fae2ef3d8c7bdca6deb1125befb52554bc9d6fbbebec5f733815f8d043215f',
  // The webhook receipt table left the registry with the GitHub model; existing databases keep it, unread.
  'sha256:7de34c0370b76022eb3a031341cf39d6530a12c4985302dad97da7f5479ab8a9',
  // GY-2874: the settled-delivery SQL no longer reads the deleted containment quarantine.
  'sha256:e07c6de88732eb753880f822b11c8f41543f7f2817001cd65fec79b954f71281',
  // GY-2876: the flow analytics and proof grant tables left the registry, and the migration drops them.
  'sha256:74c1eb046c1959bdbd71f79b8f536fb3f3af2b042547aa13c5cb5ff26924ceb9',
  // GY-2989: the product review screenshots table.
  'sha256:dcefbd2e92eecbef78eb75f38e5798adcfaa3a228e7c8e59ddab7f4e95e02627',
  // GY-2986: a person's human: answer stays in the coordination view for its head whatever the base.
  'sha256:72e499b9d63b92e474fa67e9ba27b7b89db644b5f9e18d3adf9b911d4e364e06',
  // GY-3013: migrate retired document fields once instead of stripping them on reads and writes.
  'sha256:e9966540eb026ae6f07a7abbd5ceacfc8dd90ffe41f8adbbb1f965aacd70457b',
  // GY-3017: retire job holds, unused work-index columns and legacy observation tables.
  'sha256:d1fad9115075e03bf688396b51c2aa4470a2bd66c1e54138787ba0b33b43acbb',
  // GY-3035: indexed decision peers; unchanged peer columns do not lock live coordination writes.
  'sha256:718f3640a5d9356b5444e6e949a945fce073e547bb395212a9e745a663e7c2c4',
  // GY-3076: persist browser sign-in session digests across server restarts.
  'sha256:a0047ee2fd35c862cfd4e38f8bf33620933ea67ebe26f5092acca63f83eb9a5b',
  // GY-3088: the work index and work tables' session, queue and pane definitions.
  'sha256:661c3ea67aac115ddefbbbe929990108ae67c6a8f2bb22d34ce583be417b6274',
  // GY-3018: retire validation runner and attribution tables after sign-in and work-index updates.
  'sha256:a127cbeeb6417fece94948bf7e28c43443b9c1f66a39c2023d15779b9935e0d8',
  // GY-3095: repeats of one registry refusal counted beside its ledger row.
  'sha256:c15146d251fe89e369361909267ff9ec32bbdb7d5d78ec2c935047711038d410',
  // GY-3111: ledger compaction's saved cursor and the per-item delivery event index.
  'sha256:9a5c9509616909d7861dda1419ec1f51914c392097d5313bd06ae565c53fd248',
  // GY-3215: teammates the operator invited.
  'sha256:0161aa6cf3d5e2729cfe74ed8bb00596640b6185d0e51dc72ff4b3c77a22d6d0',
  // GY-3257: durable review/producer ledgers and dispatch cursor.
  'sha256:7e40bafabb2d9745ec219230a13720fb068698526ed76387d97b905680d40d54',
  // GY-3267: the merge trial's kept browser-case screenshots.
  'sha256:e90c91c8758dbce1c60a7a1222e98ece78afdf3dc01a60d33c2cd51ae02b49ac',
  // GY-3274: the dashboard's mirror of the product brief.
  'sha256:85493afad035ef44abc73d285087957a50ecd7b0645f115e74333d7cd0afe6c5',
  // GY-3285: the worker identities the loop mints (worker_identities).
  'sha256:1bce790a9dbe36be15e441fb9078bf11c59fc23e9f6f53b953764f467cd4795c',
  // GY-3289: the tokens each agent session's runtime reported.
  'sha256:d5e9402af9e1d919297126a126306a2a4b4cfa3882f8e6ebe8e5fd34465832ce',
  // GY-3341: the work index records when a settled delivery merged (merged_at), the recent-merge
  // window the loop's own open-only coordination read keeps.
  'sha256:92dac9aae16df5cec676dd300b3a06bde8ca5e4879ccf05bf83a0ced499ae504',
  // GY-3342: ledger compaction may delete loop-state bookkeeping rows past the retention window.
  'sha256:661de45866391f1a2af23e4209ecf6dd1f74e56212a60950db6223f4828a067a',
  // GY-3385: the reporter identities a Master issues peer installs on its host (reporter_identities).
  'sha256:4f8d8e3473c38d69bf733e899efb6cc30937564188b320ba0e94cb7ef75243af',
  // GY-3402: the install-wide record reads (registry, connect, team access) by an index on kind family.
  'sha256:9de9a189bd4dc3a4eefb2aa95f14728b78bb11abf292b60e8307ea95701546a9',
  // GY-3514: a teammate's one-use invite links.
  'sha256:7afddc723107a3fa442bc324ec8900b253ee732711d8be84b6751100987fb881',
  // GY-3539: the work index's resources are the declared exclusive resources only; planned files are advisory.
  'sha256:81ef8c55e2436e897df225a3bac46964aab8b0b25838e020b870abc4b96bb34d',
  // GY-3593: the caretaker identity the loop mints.
  'sha256:547e64f90d1c902e7774b34320e359616bf0e72c91e536b7e2807131c58ad5c3',
  // GY-3671: each person's last look at Home (home_visits).
  'sha256:4e8e9cd523874b3e522c8c2142b9cca07e18b3a6ec672c53c94e8036567ed8e3',
  // GY-3716: the coordination view keeps every docs sign-off, which stands across heads of its item.
  'sha256:5603670d13084fca2b151de4b97bec3448c744b41853859ccbd62ec47ef7dda5',
  // GY-3757: per-item status reads answer from an index on the work index's item key.
  'sha256:9d89fe4556a2dc117ee1a906ec2946544dcf00871a0e53f28c3850fc15ceb6ac',
  // GY-3760: the events history page reads its rows by partial indexes on the kinds that are not routine.
  'sha256:1e9ef1b8da475b417f9997ee1c93ce1a4058463c3c937c4b959c49f180b9ed5c',
  // GY-3763: the flow numbers read the window's whole-document rows by an index on insertion time.
  'sha256:f1d3cc7339c568bbaafae395d7797b12269dca54f4857e53044ceb8429aa5169',
  // GY-3764: the work index carries each item's attempts and when they or its stage last changed, for the flow.
  'sha256:07eba85cc444266e130cecaea2e8864cd68ce7faa3dffd18a2f62442cfb87adb',
  // GY-3765: events carry a whole-document row's stage, so the flow reads it without the document.
  'sha256:1b6fb63b9ac162fd425c426a2fcfae8522e465611dfc30c7eed31866ce85816f',
  // GY-3768: the events trigger lets the stage backfill add a missing stage to a delta row, found by a partial index.
  'sha256:cefe302b733ea489e9242037aaf602f43c1389eea075783e9ae3b58adcc85c0b',
  // GY-3809: the stage backfill's trigger allowance and partial index are gone.
  'sha256:f6983055b8df13e1bcb3efb196d9cc092064ce109949cddcedbb853c5fd91715',
  // GY-3945: partial index on open work_index rows and timestamp index on session_usage.
  'sha256:055746cec2b8073ed1b522b414445a00c875239b32c9cd00fb305d4292e6ac8a',
  // GY-4005: the agent registry's document in its own row (agent_registry); unread registry kinds expire after a week.
  'sha256:55f9a2260431c7041b542d21f4de11f991e3bce670d472019e786ea3a40f075a',
  // GY-4061: the work index's projection (the coordination view's SQL document) removes each document's keys once and reads each tail's array once.
  'sha256:538b194731de7a5d173b0473e5488dc3de3c81eddb3892f64da766f77fc37aa2',
  // GY-4080: the events trigger lets compaction remove github.queue and merge-writer.trial-step rows too.
  'sha256:337ae3fdb7748d4f34cf13ddf1fb870de591bf5d82bc476a411a0483aeaf9fe9',
  // GY-4132: the events trigger lets compaction promote or re-base delta rows when deleting expired whole saves.
  'sha256:ade3c62b42bcf0e04117fd0ae5a10d9250bb5d07a5de9367919ab46581001723',
  // GY-4284: ledger_compaction_cursor stores structured progress so compaction resumes across restarts.
  'sha256:e6c9166525a256774a1b16102dfed833f75a12e9dcf3ccadb7baf3180fbe5284',
  // GY-4471: the events trigger lets compaction remove agent-registry.selected rows past the fortnight.
  'sha256:258fbf0d439819ba3a937e09097fec08c61fac0b51a0c475eeded637f129b758',
  // GY-4551: the teammate and invite tables left the registry with sharing; existing databases keep them, unread.
  'sha256:0f81409c920c8457f1806d0f64d5cf57fad5e91510b655b288b4869afd0f4878',
];
/** The schema generation the code in this process expects: its table definitions' place in the lineage. */
export const schemaVersion = schemaGenerations.length - 1;
