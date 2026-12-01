import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { patchEnv } from './env.js';

const fakeNode = { ID: 'nFAKE123CNTRL', DNSName: 'yard.tail-test.ts.net.', TailscaleIPs: ['100.64.0.7', 'fd7a::7'], Online: true };

/**
 * A fake `tailscale` in DIR/bin, the only thing stubbed: `status --json` answers SELF, and the serve
 * config is DIR/serve.json, a port → target map that `serve --bg --http=PORT TARGET` writes as the real
 * command does. `serve status --json` reports it in Tailscale's own shape (TCP and Web), plus any https
 * mapping in DIR/served-https.json (`{ "8447": "http://127.0.0.1:4100" }`), as `serve --bg --https=8447` makes.
 */
export async function fakeTailscale(dir: string, self: object = fakeNode) {
  await mkdir(join(dir, 'bin'), { recursive: true });
  const script = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const file = path.join(__dirname, '..', 'serve.json'), https = path.join(__dirname, '..', 'served-https.json'), log = path.join(__dirname, '..', 'calls.log');
const self = ${JSON.stringify(self)}, host = self.DNSName.replace(/\\.$/, '');
const args = process.argv.slice(2);
fs.appendFileSync(log, JSON.stringify(args) + '\\n');
const read = name => fs.existsSync(name) ? JSON.parse(fs.readFileSync(name, 'utf8')) : {};
const config = read(file);
if (args[0] === 'status') { process.stdout.write(JSON.stringify({ Self: self })); process.exit(0); }
if (args[0] === 'serve' && args[1] === 'status') {
  const status = { TCP: {}, Web: {} };
  for (const [kind, ports] of [['HTTP', config], ['HTTPS', read(https)]]) for (const [port, target] of Object.entries(ports)) {
    status.TCP[port] = { [kind]: true };
    status.Web[host + ':' + port] = { Handlers: { '/': { Proxy: target } } };
  }
  process.stdout.write(JSON.stringify(status)); process.exit(0);
}
if (args[0] === 'serve' && args[1] === 'reset') { fs.writeFileSync(file, '{}'); process.exit(0); }
if (args[0] === 'serve') {
  const joined = args.join(' '), httpsMatch = /--https=(\\d+)/.exec(joined), httpMatch = /--http=(\\d+)/.exec(joined);
  if (httpsMatch) {
    const mappings = read(https);
    if (args[args.length - 1] === 'off') delete mappings[httpsMatch[1]];
    else mappings[httpsMatch[1]] = args[args.length - 1];
    fs.writeFileSync(https, JSON.stringify(mappings)); process.exit(0);
  }
  if (httpMatch) {
    if (args[args.length - 1] === 'off') delete config[httpMatch[1]];
    else config[httpMatch[1]] = args[args.length - 1];
    fs.writeFileSync(file, JSON.stringify(config)); process.exit(0);
  }
}
process.exit(1);
`;
  await writeFile(join(dir, 'bin', 'tailscale'), script);
  await chmod(join(dir, 'bin', 'tailscale'), 0o755);
  return join(dir, 'bin');
}

/** Puts BIN first on this process's PATH, as the host loop finds `tailscale`; returns the restore. */
export function onPath(bin: string) {
  return patchEnv({ PATH: `${bin}:${process.env.PATH}` });
}
