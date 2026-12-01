// This host's tailnet: `up` serves each install tailnet-only with `tailscale serve` (never Funnel), and
// `install move` turns that mapping off on the source host.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** This host's Tailscale node from `tailscale status --json`; no Tailscale, or one not running, is no tailnet (the install carries on locally). */
export async function readTailnet(): Promise<{ dnsName: string | null; ip: string | null; deviceId: string | null } | null> {
  try {
    const self = JSON.parse((await promisify(execFile)('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 10_000 })).stdout)?.Self;
    if (!self || self.Online === false) return null;
    const ip = Array.isArray(self?.TailscaleIPs) ? self.TailscaleIPs.find((address: unknown) => typeof address === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(address)) ?? null : null;
    const deviceId = typeof self?.ID === 'string' && self.ID ? self.ID : null;
    return typeof self?.DNSName === 'string' || ip ? { dnsName: typeof self?.DNSName === 'string' && self.DNSName ? self.DNSName : null, ip, deviceId } : null;
  } catch { return null; }
}
export type ServeStatus = { TCP?: Record<string, { HTTPS?: boolean }>; Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }> };
/** Whether a handler at ADDRESS proxies to this install's loopback PORT, or its serve socket on that port (GY-3486). */
export const servesInstall = (address: string, proxy: string | undefined, port: string) => {
  try {
    const parsed = new URL(proxy!);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && (parsed.port || (parsed.protocol === 'https:' ? '443' : '80')) === port) return true;
  } catch { /* not a URL */ }
  return !!proxy?.startsWith('unix:') && address.slice(address.lastIndexOf(':') + 1) === port;
};
