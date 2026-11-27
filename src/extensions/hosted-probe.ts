import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

import type { HostedEndpointObservation } from '../shared/contracts';
import { hostedHttpsUrl } from './hosted-config';

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) {
  blocked.addSubnet(address, prefix);
}
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) {
  blocked.addSubnet(address, prefix, 'ipv6');
}

export function isPublicProbeAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4: return !blocked.check(address);
    case 6: return /^[23][0-9a-f]{3}:/i.test(address) && !blocked.check(address, 'ipv6');
    default: return false;
  }
}

export function classifyHostedResponse(url: URL, statusCode: number, location?: string): HostedEndpointObservation {
  if (statusCode >= 200 && statusCode < 300) return { state: 'reachable', statusCode };
  if (statusCode === 401 || statusCode === 403) return { state: 'restricted', statusCode };
  if (statusCode >= 300 && statusCode < 400) {
    try {
      const target = location ? new URL(location, url) : undefined;
      if (target && (
        target.hostname.endsWith('.cloudflareaccess.com')
        || target.pathname.startsWith('/cdn-cgi/access/login')
        || target.hostname === 'auth.openai.com'
      )) {
        return { state: 'restricted', statusCode };
      }
    } catch {
      // A malformed Location still represents a redirect response.
    }
    return { state: 'redirected', statusCode };
  }
  return { state: 'unhealthy', statusCode };
}

export async function probeHostedEndpoint(value: string): Promise<HostedEndpointObservation> {
  const url = hostedHttpsUrl(value);
  if (!url || url.port || !url.hostname.includes('.') || isIP(url.hostname)) return { state: 'unchecked' };

  const signal = AbortSignal.timeout(3_000);
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve({ state: 'unavailable' }), { once: true });
    const probe = request(url, {
      method: 'HEAD',
      agent: false,
      signal,
      lookup(hostname, options, callback) {
        // Pass validated addresses directly to the socket so DNS is resolved only once.
        void lookup(hostname, { all: true }).then((addresses) => {
          const publicAddresses = addresses.filter(({ address }) => isPublicProbeAddress(address));
          if (!publicAddresses.length) callback(new Error('No public endpoint address.'), '');
          else if (options.all) callback(null, publicAddresses);
          else callback(null, publicAddresses[0].address, publicAddresses[0].family);
        }, (error: NodeJS.ErrnoException) => callback(error, ''));
      },
    }, (response) => {
      resolve(classifyHostedResponse(url, response.statusCode ?? 500, response.headers.location));
      response.destroy();
    });
    probe.on('error', () => resolve({ state: 'unavailable' }));
    probe.end();
  });
}
