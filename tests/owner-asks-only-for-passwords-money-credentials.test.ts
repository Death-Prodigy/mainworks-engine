import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// GY-4302 AC-1 (1): Enumerate every user-visible text in src/ that asks a person to run a command
// (for example 'Run this in a terminal', 'run mainworks', 'in a terminal', hostAddCommand(, or
// 'with mainworks host add') and assert each is in an allowlist whose entries all need a password,
// a payment, or a credential for a person; all other asks are replaced by the Lead or loop doing
// the step itself.

const proof = 'unit:owner-asks-only-for-passwords-money-credentials';
const root = fileURLToPath(new URL('..', import.meta.url));

type PersonNeed = 'password' | 'payment' | 'credential';

interface AllowlistEntry {
  file: string;
  match: RegExp;
  needs: PersonNeed;
  reason: string;
}

/**
 * Single allowlist for every remaining user-visible text in src/ that asks a person to run a
 * command. Every entry MUST match the user-visible message text (never a source identifier) and
 * carry a genuine password, payment, or credential-for-a-person justification.
 */
const OWNER_COMMAND_ASK_ALLOWLIST: readonly AllowlistEntry[] = [
  // Tailscale installation and personal account sign-in
  { file: 'src/up.ts', match: /install Tailscale .*rerun mainworks up/, needs: 'credential', reason: 'Installing and signing into Tailscale requires the owner account credentials' },
  { file: 'src/team-access.ts', match: /Tailscale is not serving .*rerun mainworks up/, needs: 'credential', reason: 'Installing and signing into Tailscale requires the owner account credentials' },
  // Initial `mainworks up` / `mainworks install` prerequisites, admin credentials, provider tokens
  { file: 'src/up.ts', match: /Preflight needs a person on this machine/, needs: 'credential', reason: 'Initial machine preflight requires personal CLI logins or system prerequisites' },
  { file: 'src/up.ts', match: /Still waiting on .*rerun mainworks up/, needs: 'credential', reason: 'Waiting on owner sign-in or credential setup during initial mainworks up' },
  { file: 'src/up.ts', match: /refused the recorded .*rerun mainworks up/, needs: 'credential', reason: 'Re-issuing refused credentials requires the owner admin credential' },
  { file: 'src/up.ts', match: /onboarding: .*rerun mainworks up/, needs: 'credential', reason: 'Initial onboarding during mainworks up uses the owner GitHub credential' },
  { file: 'src/up.ts', match: /accounts: .*mainworks install/, needs: 'credential', reason: 'Re-issuing deployment worker credentials requires the owner install credentials' },
  { file: 'src/up.ts', match: /master-loop: .*mainworks master init --token-stdin/, needs: 'credential', reason: 'Supplying the master credential via stdin requires the owner token' },
  { file: 'src/up.ts', match: /publishOnboarding refuses: .*rerun mainworks init/, needs: 'credential', reason: 'Initial repository setup before mainworks up uses the owner session' },
  { file: 'src/setup-from-zero.ts', match: /'run mainworks up from this checkout'/, needs: 'credential', reason: 'Initial install requires the owner credentials and accounts' },
  { file: 'src/setup-from-zero.ts', match: /'run mainworks up and connect agent accounts/, needs: 'credential', reason: 'Connecting agent accounts requires personal account logins' },
  { file: 'src/setup-from-zero.ts', match: /'run mainworks master init --token-stdin/, needs: 'credential', reason: 'Rewriting the unit with a new master credential requires the owner token' },
  { file: 'src/setup-from-zero.ts', match: /remove the conflicting systemd drop-in.*then rerun mainworks up/, needs: 'credential', reason: 'Re-applying initial host unit setup after removing a manual drop-in uses the owner install session' },
  { file: 'src/host-readiness.ts', match: /rerun mainworks up from this checkout; its Herdr step/, needs: 'credential', reason: 'Initial Herdr plugin setup during mainworks up uses the owner host session' },
  { file: 'src/install/index.ts', match: /Run mainworks install from the checkout/, needs: 'credential', reason: 'Initial installation uses owner repository and provider credentials' },
  { file: 'src/install/index.ts', match: /service was not observed on .*run mainworks install/, needs: 'payment', reason: 'Provisioning a hosting service requires the owner hosting account and billing' },
  { file: 'src/install/index.ts', match: /names no server URL; rerun mainworks install/, needs: 'credential', reason: 'Re-provisioning installation credentials requires owner credentials' },
  { file: 'src/install/index.ts', match: /No credential is saved for .*run mainworks principal remove/, needs: 'credential', reason: 'Re-issuing a principal credential requires admin credentials' },
  { file: 'src/install/index.ts', match: /No credential is saved for .*rerun mainworks install/, needs: 'credential', reason: 'Re-issuing saved credentials requires owner installation credentials' },
  { file: 'src/install/index.ts', match: /server\.env could not be read.*Rerun mainworks install/, needs: 'credential', reason: 'Rewriting server credentials requires owner installation credentials' },
  { file: 'src/install/index.ts', match: /Recording the owner failed.*run mainworks config owner/, needs: 'credential', reason: 'Recording the commit author identity requires the owner admin credential' },
  { file: 'src/install/org-deploy-keys.ts', match: /HUMAN: an owner of .*mainworks up --push-auth gh/, needs: 'credential', reason: 'Enabling GitHub org deploy keys or supplying a fine-grained token requires org admin credentials' },
  { file: 'src/install/paths.ts', match: /No install .*run mainworks up --repo OWNER\/NAME/, needs: 'credential', reason: 'First-time installation requires owner credentials' },
  { file: 'src/install/secrets.ts', match: /Run mainworks principal remove/, needs: 'credential', reason: 'Managing principal credentials requires the owner admin credential' },
  { file: 'src/install/secrets.ts', match: /run mainworks principal remove/, needs: 'credential', reason: 'Managing principal credentials requires the owner admin credential' },
  { file: 'src/install/local-runtime.ts', match: /cluster password file .*rerun mainworks install/, needs: 'password', reason: 'Recreating the local database cluster password requires owner install' },
  { file: 'src/install/local-runtime.ts', match: /is missing; run mainworks install --provider local/, needs: 'credential', reason: 'Creating the local runtime environment credentials requires owner install' },
  { file: 'src/install/transport.ts', match: /could not be given to .*rerun mainworks install/, needs: 'password', reason: 'Changing file ownership as root requires a root/sudo password' },
  { file: 'src/install/cli-release.ts', match: /No Mainworks install found.*run mainworks install/, needs: 'credential', reason: 'First-time installation requires owner credentials' },
  { file: 'src/install/loop-unit.ts', match: /run mainworks master init from the coordinator checkout/, needs: 'credential', reason: 'Initial supervisor unit setup uses the owner checkout and token' },
  { file: 'src/cli/install.ts', match: /No installation .*run mainworks install/, needs: 'credential', reason: 'Initial installation requires owner credentials' },
  { file: 'src/cli/master-setup.ts', match: /No deployment is recorded.*run mainworks install/, needs: 'credential', reason: 'Initial deployment requires owner provider credentials' },
  { file: 'src/cli/brief.ts', match: /No install found.*run mainworks install/, needs: 'credential', reason: 'Initial installation requires owner credentials' },
  { file: 'src/cli/brief.ts', match: /No operator credential found.*run mainworks install/, needs: 'credential', reason: 'Provisioning an operator credential requires owner credentials' },
  { file: 'src/cli/infra.ts', match: /No infra credential.*run mainworks infra take/, needs: 'credential', reason: 'Minting an infra credential requires an authorized install credential' },
  { file: 'src/server/routes/infra.ts', match: /This infra credential is not valid; run mainworks infra take/, needs: 'credential', reason: 'Minting an infra credential requires an authorized install credential' },
  { file: 'src/master/config.ts', match: /run mainworks install --apply, or mainworks master init --token-stdin/, needs: 'credential', reason: 'Supplying the initial master credential requires owner credentials' },
  { file: 'src/master/autonomy.ts', match: /run mainworks master autonomy --admin-token-stdin/, needs: 'credential', reason: 'Provisioning the operator-agent identity requires the owner admin token' },
  { file: 'src/dispatch/effects.ts', match: /run mainworks master autonomy --admin-token-stdin/, needs: 'credential', reason: 'Provisioning the operator-agent identity requires the owner admin token' },
  { file: 'src/repository-setup.ts', match: /Run mainworks install --apply to provision installation credentials/, needs: 'credential', reason: 'Provisioning installation credentials requires owner credentials' },
  { file: 'src/readiness.ts', match: /Install an agent CLI .*rerun `mainworks init --scan --apply`/, needs: 'credential', reason: 'Installing and logging into an agent CLI requires person credentials' },
  // Owner commit identity (admin-only)
  { file: 'src/server/routes/owner.ts', match: /Only the owner sets who commits are authored by/, needs: 'credential', reason: 'Setting commit authorship requires the owner admin credential' },
  { file: 'src/cli/config-owner.ts', match: /Run mainworks config owner/, needs: 'credential', reason: 'Setting commit authorship requires the owner admin credential' },
  // Root/sudo required once on a host (AppArmor profile or build-machine root setup)
  { file: 'src/merge-writer/trial-apparmor.ts', match: /rerun mainworks up, which writes the .*AppArmor profile/, needs: 'password', reason: 'Loading a system AppArmor profile requires a sudo password once on that host' },
  { file: 'src/daemon/control-plane.ts', match: /load the mainworks-trial AppArmor profile.*rerun mainworks up/, needs: 'password', reason: 'Loading a system AppArmor profile requires a sudo password once on that host' },
  { file: 'src/cli/master-status.ts', match: /Trial AppArmor profile: rerun mainworks up to load mainworks-trial/, needs: 'password', reason: 'Loading a system AppArmor profile requires a sudo password once on that host' },
  { file: 'src/hosts.ts', match: /needs a sudo password once to prepare/, needs: 'password', reason: 'First-time preparation of a never-prepared host requires a sudo password once' },
  { file: 'src/hosts.ts', match: /On the Mainworks machine run: mainworks host add/, needs: 'password', reason: 'Printed after manual sudo sh prepare.sh on a host with no SSH login' },
  { file: 'src/hosts.ts', match: /graphyard-host-shim is older than this release: run \$\{hostAddCommand/, needs: 'password', reason: 'Updating a host whose helper lacks required trial verbs and cannot self-update requires sudo once' },
  { file: 'src/hosts.ts', match: /Docker failed .*run \$\{hostAddCommand|Docker is not enabled .*run \$\{hostAddCommand|Docker does not: run \$\{hostAddCommand/, needs: 'password', reason: 'Repairing rootless Docker or lingering on a build machine requires sudo once' },
  { file: 'src/hosts.ts', match: /does not answer graphyard-host-shim's probe: run \$\{hostAddCommand/, needs: 'password', reason: 'Preparing an unprepared build machine requires sudo once' },
  { file: 'src/hosts.ts', match: /helper cannot self-update: \$\{hostAddCommand/, needs: 'password', reason: 'Replacing a helper that lacks any update verb requires sudo once' },
  { file: 'src/hosts.ts', match: /plain shell.*run \$\{hostAddCommand|logs in as root; run \$\{hostAddCommand|in the docker group.*run \$\{hostAddCommand/, needs: 'password', reason: 'Creating the restricted gy-compute user with rootless Docker requires sudo once' },
  { file: 'src/hosts.ts', match: /takes no sessions: run \$\{hostAddCommand|add it with mainworks host add/, needs: 'password', reason: 'Preparing or adding a build machine for remote sessions may require sudo once' },
  { file: 'src/cli/hosts.ts', match: /Add one with mainworks host add YOU@HOST/, needs: 'password', reason: 'Preparing a new build machine may require a sudo password once' },
  { file: 'src/guide/setup.ts', match: /Add a compute machine with \\`\$\{COMMAND_NAME\} host add YOU@HOST\\`/, needs: 'password', reason: 'Preparing a new build machine may require a sudo password once' },
  { file: 'src/guide/infra.ts', match: /Add a machine once with \\`\$\{COMMAND_NAME\} host add YOU@HOST\\`/, needs: 'password', reason: 'Preparing a new build machine may require a sudo password once' },
  { file: 'src/host-shim.ts', match: /this helper has no trusted signer: run mainworks host add/, needs: 'password', reason: 'A host without a trusted signer file requires one-time sudo preparation' },
  { file: 'src/merge-writer/remote-shards.ts', match: /Run mainworks host add .*sudo asked once|Run \$\{hostAddCommand|run \$\{hostAddCommand/, needs: 'password', reason: 'A host whose helper cannot self-update requires one-time sudo preparation' },
  // Agent CLI login on host
  { file: 'src/cli/master-registry.ts', match: /No agent CLI login was found on this host; log one in/, needs: 'credential', reason: 'Logging into an agent CLI requires the person account credentials' },
  // Database restore after failed migration / install migration over SSH
  { file: 'src/cli/upgrade.ts', match: /rollforward:.*rerun mainworks upgrade/, needs: 'credential', reason: 'Restoring a production database backup requires operator credentials' },
  { file: 'src/backup.ts', match: /Restore requires a database migrated .*run \\`mainworks db migrate\\`/, needs: 'credential', reason: 'Migrating and restoring a production database requires operator credentials' },
  { file: 'src/guide/infra.ts', match: /move an install to another host, run \\`\$\{COMMAND_NAME\} install move/, needs: 'credential', reason: 'Moving an install copies mode-0600 credentials and database over SSH using owner credentials' },
];

/**
 * Commands directed at agents (workers, reviewers, Lead) or internal CLI skew/setup automation,
 * identified strictly by the command text itself — never by source identifiers and never exempting
 * owner-facing terminal asks.
 */
const AGENT_COMMAND_TEXT = /\b(?:run|rerun):?\s+\\?[`'"]?(?:mainworks|graphyard|\$\{COMMAND_NAME\})\s+(?:sync|verify|e2e\s+sync|bench\s+trial|paths\b|master\s+(?:attest|host-causes\s+clear|registry\s+propose|start|restart)|lead\s+host-causes\s+clear|upgrade\b(?!.*--to)|init\s+--scan(?!.*Install an agent CLI)|doctor\b|up[^\n]*?\s+--agent\b)/i;
const SHARE_FOLLOWUP_TEXT = /that install can now run mainworks host add/i;

function walkTs(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walkTs(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(full);
  }
  return files;
}

interface FoundAsk {
  file: string;
  line: number;
  text: string;
  kind: 'terminal' | 'run-command';
}

function enumerateOwnerCommandAsks(): FoundAsk[] {
  const found: FoundAsk[] = [];
  const terminalPattern = /Run this in a terminal|\bin a terminal\b/i;
  const runCommandPatterns = [
    /\b(?:run|rerun):?\s+\\?[`'"]?(?:mainworks|graphyard|\$\{COMMAND_NAME\})\s+[a-z]/i,
    /\bwith\s+\\?[`'"]?(?:mainworks|graphyard|\$\{COMMAND_NAME\})\s+host\s+add\b/i,
    /\bhostAddCommand\(/,
  ];

  for (const abs of walkTs(join(root, 'src'))) {
    const rel = abs.slice(root.length);
    const lines = readFileSync(abs, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('import ') || trimmed.startsWith('export const hostAddCommand')) continue;
      // Exclude the physical payment card terminal example in src/model/human-proof.ts
      if (rel === 'src/model/human-proof.ts' && trimmed.includes('a card in a terminal')) continue;
      if (terminalPattern.test(line)) {
        found.push({ file: rel, line: i + 1, text: trimmed, kind: 'terminal' });
      } else if (runCommandPatterns.some(pattern => pattern.test(line))) {
        found.push({ file: rel, line: i + 1, text: trimmed, kind: 'run-command' });
      }
    }
  }
  return found;
}

test(`${proof} — every user-visible command ask in src/ is in the allowlist and needs a password, payment, or credential for a person`, () => {
  const validNeeds = new Set<PersonNeed>(['password', 'payment', 'credential']);
  for (const entry of OWNER_COMMAND_ASK_ALLOWLIST) {
    assert.ok(validNeeds.has(entry.needs), `allowlist entry for ${entry.file} must justify password, payment, or credential`);
    assert.ok(entry.reason.trim().length > 10, `allowlist entry for ${entry.file} must state why it needs a person`);
  }

  const found = enumerateOwnerCommandAsks();
  const terminalAsks = found.filter(item => item.kind === 'terminal');
  assert.deepEqual(
    terminalAsks.map(item => `${item.file}:${item.line}: ${item.text}`),
    [],
    'no user-visible text in src/ may tell a person to run a command in a terminal',
  );

  const unallowed = found.filter(item =>
    !OWNER_COMMAND_ASK_ALLOWLIST.some(entry => entry.file === item.file && entry.match.test(item.text))
    && !AGENT_COMMAND_TEXT.test(item.text)
    && !SHARE_FOLLOWUP_TEXT.test(item.text),
  );
  assert.deepEqual(
    unallowed.map(item => `${item.file}:${item.line}: ${item.text}`),
    [],
    'every user-visible owner command ask in src/ must be automated/removed or justified in the allowlist as needing a password, payment, or credential for a person',
  );

  // Every allowlist entry must still match at least one real ask in src/ (no dead/stale entries).
  const stale = OWNER_COMMAND_ASK_ALLOWLIST.filter(entry => !found.some(item => item.file === entry.file && entry.match.test(item.text)));
  assert.deepEqual(
    stale.map(entry => `${entry.file}: ${entry.match}`),
    [],
    'remove stale allowlist entries that no longer match any text in src/',
  );
});
