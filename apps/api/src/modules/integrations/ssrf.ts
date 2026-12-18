import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';

/**
 * Protection against webhooks being pointed at the server's own network (server-side request forgery,
 * ADR-023). A webhook host must resolve only to public addresses. Company-internal receivers can be
 * allowed with WEBHOOK_ALLOW_PRIVATE_HOSTS. Link-local and cloud metadata addresses are never allowed.
 * Checked when an endpoint is saved and again on every send, at connect time (so a host name that
 * changes its address after the check is still caught).
 */

/** Never allowed, whatever the allow-list says. */
const NEVER = new BlockList();
NEVER.addSubnet('0.0.0.0', 8, 'ipv4'); // "this network"
NEVER.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local, includes 169.254.169.254 (cloud metadata)
NEVER.addAddress('100.100.100.200', 'ipv4'); // cloud metadata (some providers)
NEVER.addSubnet('224.0.0.0', 4, 'ipv4'); // multicast
NEVER.addSubnet('240.0.0.0', 4, 'ipv4'); // reserved and broadcast
NEVER.addAddress('::', 'ipv6');
NEVER.addSubnet('fe80::', 10, 'ipv6'); // link-local
NEVER.addAddress('fd00:ec2::254', 'ipv6'); // cloud metadata
NEVER.addSubnet('ff00::', 8, 'ipv6'); // multicast

/** Private, loopback and other non-public ranges: allowed only through the allow-list. */
const PRIVATE = new BlockList();
PRIVATE.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('100.64.0.0', 10, 'ipv4'); // carrier-grade NAT
PRIVATE.addSubnet('127.0.0.0', 8, 'ipv4'); // loopback
PRIVATE.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE.addSubnet('192.0.0.0', 24, 'ipv4');
PRIVATE.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE.addSubnet('198.18.0.0', 15, 'ipv4'); // benchmarking
PRIVATE.addAddress('::1', 'ipv6'); // loopback
PRIVATE.addSubnet('fc00::', 7, 'ipv6'); // unique local
PRIVATE.addSubnet('64:ff9b::', 96, 'ipv6'); // NAT64 (could reach any IPv4 address)
PRIVATE.addSubnet('2001:db8::', 32, 'ipv6'); // documentation

const LOCAL_NAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export interface TargetPolicy {
  /** Host names (exact) and IP addresses or ranges (CIDR) from WEBHOOK_ALLOW_PRIVATE_HOSTS. */
  allowHosts: Set<string>;
  allowRanges: BlockList;
  /** Development and tests: http://localhost may be used, so loopback is fine for local names. */
  allowLocalhost: boolean;
}

/** Parses WEBHOOK_ALLOW_PRIVATE_HOSTS: a comma-separated list of host names, IP addresses and CIDR ranges. */
export function parseAllowList(value: string | undefined, allowLocalhost: boolean): TargetPolicy {
  const allowHosts = new Set<string>();
  const allowRanges = new BlockList();
  for (const raw of (value ?? '').split(',')) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    const [addr, bits] = entry.split('/');
    const family = isIP(addr ?? '');
    if (family) {
      const type = family === 4 ? 'ipv4' : 'ipv6';
      if (bits === undefined) allowRanges.addAddress(addr!, type);
      else allowRanges.addSubnet(addr!, Number(bits), type);
    } else {
      allowHosts.add(entry);
    }
  }
  return { allowHosts, allowRanges, allowLocalhost };
}

/** The IPv4 address inside an IPv4-mapped IPv6 address (::ffff:10.0.0.1), or the address unchanged. */
function unmap(address: string): { address: string; type: 'ipv4' | 'ipv6' } {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (dotted) return { address: dotted[1]!, type: 'ipv4' };
  // The URL parser writes ::ffff:192.168.1.5 as ::ffff:c0a8:105.
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (hex) {
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return { address: [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'), type: 'ipv4' };
  }
  return { address, type: isIP(address) === 6 ? 'ipv6' : 'ipv4' };
}

/** Why SkillForge will not connect to this address for this host name, or null when it may. */
export function blockedAddressReason(hostname: string, address: string, policy: TargetPolicy): string | null {
  const { address: a, type } = unmap(address);
  if (!isIP(a)) return `${address} is not an IP address`;
  if (NEVER.check(a, type)) return `${hostname} points to ${a}, a link-local, metadata or reserved address`;
  if (!PRIVATE.check(a, type)) return null;
  const name = hostname.toLowerCase();
  if (policy.allowLocalhost && LOCAL_NAMES.has(name)) return null;
  if (policy.allowHosts.has(name) || policy.allowRanges.check(a, type)) return null;
  return `${hostname} points to ${a}, a private or internal address. Ask the server administrator to add it to WEBHOOK_ALLOW_PRIVATE_HOSTS if it is a company system.`;
}

type Lookup = (hostname: string, cb: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;
const lookupAll: Lookup = (hostname, cb) => dnsLookup(hostname, { all: true, verbatim: true }, cb);

const bareHost = (hostname: string) => hostname.replace(/^\[|\]$/g, '');

/** Resolves the URL's host and checks every address. Returns a problem, or null. */
export async function checkTargetAddress(url: string, policy: TargetPolicy, lookup: Lookup = lookupAll): Promise<string | null> {
  const host = bareHost(new URL(url).hostname);
  if (isIP(host)) return blockedAddressReason(host, host, policy);
  let addresses: LookupAddress[];
  try {
    addresses = await new Promise((resolve, reject) => lookup(host, (err, list) => (err ? reject(err) : resolve(list))));
  } catch {
    return `The host name ${host} could not be found.`;
  }
  if (addresses.length === 0) return `The host name ${host} could not be found.`;
  for (const a of addresses) {
    const reason = blockedAddressReason(host, a.address, policy);
    if (reason) return reason;
  }
  return null;
}

/**
 * A `lookup` for http.request: resolves as usual, then refuses the connection when any address is not
 * allowed. The check and the connection use the same answer, so the address cannot change in between.
 */
export function guardedLookup(policy: TargetPolicy, lookup: Lookup = lookupAll): LookupFunction {
  return (hostname, options, callback) => {
    lookup(hostname, (err, addresses) => {
      if (err) return callback(err, '', 0);
      const list = addresses.filter((a) => !options.family || a.family === options.family);
      if (list.length === 0) return callback(Object.assign(new Error(`No address found for ${hostname}`), { code: 'ENOTFOUND' }), '', 0);
      for (const a of list) {
        const reason = blockedAddressReason(hostname, a.address, policy);
        if (reason) return callback(Object.assign(new Error(reason), { code: 'EBLOCKEDADDRESS' }), '', 0);
      }
      if (options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list);
      callback(null, list[0]!.address, list[0]!.family);
    });
  };
}
