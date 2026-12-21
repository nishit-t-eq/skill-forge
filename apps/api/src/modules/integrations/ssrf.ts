import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';

/**
 * Protection against webhooks being pointed at the server's own network (server-side request forgery,
 * ADR-023). A webhook host must resolve only to public addresses. Company-internal receivers can be
 * allowed with WEBHOOK_ALLOW_PRIVATE_HOSTS. Link-local, metadata and reserved addresses are never allowed.
 * Checked when an endpoint is saved and again on every send, at connect time (so a host name that
 * changes its address after the check is still caught).
 */

/** Never allowed, whatever the allow-list says. */
const NEVER = new BlockList();
NEVER.addSubnet('0.0.0.0', 8, 'ipv4'); // "this network"
NEVER.addSubnet('169.254.0.0', 16, 'ipv4'); // link-local, includes 169.254.169.254 (cloud metadata)
NEVER.addAddress('100.100.100.200', 'ipv4'); // cloud metadata (some providers)
NEVER.addAddress('192.0.0.192', 'ipv4'); // cloud metadata (Oracle Cloud)
NEVER.addSubnet('224.0.0.0', 4, 'ipv4'); // multicast
NEVER.addSubnet('240.0.0.0', 4, 'ipv4'); // reserved and broadcast
NEVER.addAddress('::', 'ipv6');
NEVER.addSubnet('fe80::', 10, 'ipv6'); // link-local
NEVER.addAddress('fd00:ec2::254', 'ipv6'); // cloud metadata
NEVER.addSubnet('ff00::', 8, 'ipv6'); // multicast
NEVER.addSubnet('64:ff9b:1::', 48, 'ipv6'); // local-use NAT64 (could reach any IPv4 address inside the network)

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

/**
 * Where a host name listed on its own (without `=range`) may point: the usual company network ranges.
 * Never loopback, carrier-grade NAT, NAT64 or the other special ranges; those need an explicit range.
 */
const COMPANY_NETWORK = new BlockList();
COMPANY_NETWORK.addSubnet('10.0.0.0', 8, 'ipv4');
COMPANY_NETWORK.addSubnet('172.16.0.0', 12, 'ipv4');
COMPANY_NETWORK.addSubnet('192.168.0.0', 16, 'ipv4');
COMPANY_NETWORK.addSubnet('fc00::', 7, 'ipv6');

const LOCAL_NAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export interface TargetPolicy {
  /** IP addresses or ranges (CIDR) any host name may point to. */
  allowRanges: BlockList;
  /** Host names (exact) and the ranges each may point to. */
  allowHosts: Map<string, BlockList[]>;
  /** Development and tests: http://localhost may be used, so loopback is fine for local names. */
  allowLocalhost: boolean;
}

function addRange(list: BlockList, range: string): void {
  const [addr, bits] = range.split('/');
  const type = isIP(addr ?? '') === 4 ? 'ipv4' : 'ipv6';
  if (bits === undefined) list.addAddress(addr!, type);
  else list.addSubnet(addr!, Number(bits), type);
}

/**
 * Parses WEBHOOK_ALLOW_PRIVATE_HOSTS, a comma-separated list of:
 * - `10.20.0.0/16` or `10.20.0.5`: any host name may point into this range or to this address;
 * - `hr.internal.example=10.20.0.0/16` (or `=10.20.0.5`): this host name may point into this range only.
 *   List the name again for more ranges;
 * - `hr.internal.example` on its own: this host name may point into the usual company network ranges
 *   (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, fc00::/7), never loopback or other special addresses.
 */
export function parseAllowList(value: string | undefined, allowLocalhost: boolean): TargetPolicy {
  const allowHosts = new Map<string, BlockList[]>();
  const allowRanges = new BlockList();
  const forHost = (name: string) => allowHosts.get(name) ?? allowHosts.set(name, []).get(name)!;
  for (const raw of (value ?? '').split(',')) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    const [name, range] = entry.split('=');
    if (range !== undefined) {
      const list = new BlockList();
      addRange(list, range.trim());
      forHost(name!.trim()).push(list);
    } else if (isIP(entry.split('/')[0] ?? '')) {
      addRange(allowRanges, entry);
    } else {
      forHost(entry).push(COMPANY_NETWORK);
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
  if (hex) return { address: fromHexPair(hex[1]!, hex[2]!), type: 'ipv4' };
  return { address, type: isIP(address) === 6 ? 'ipv6' : 'ipv4' };
}

function fromHexPair(hiHex: string, loHex: string): string {
  const hi = parseInt(hiHex, 16);
  const lo = parseInt(loHex, 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
}

/** The 16 bytes of an IPv6 address, or null when it is not one. */
function ipv6Bytes(address: string): number[] | null {
  if (isIP(address) !== 6) return null;
  let text = address;
  // A dotted IPv4 tail (64:ff9b::10.0.0.1) becomes two hex groups.
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (tail) {
    const [a, b, c, d] = tail.slice(1).map(Number) as [number, number, number, number];
    text = text.slice(0, tail.index) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, rest] = text.split('::') as [string, string | undefined];
  const groups = (s: string | undefined) => (s ? s.split(':') : []);
  const left = groups(head);
  const right = groups(rest);
  const all = rest === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
  return all.flatMap((g) => {
    const n = parseInt(g, 16);
    return [n >> 8, n & 255];
  });
}

/**
 * The IPv4 address a NAT64 address leads to (64:ff9b::/96 and the local-use 64:ff9b:1::/48, with the
 * IPv4 address in the last 32 bits), or null for any other address.
 */
export function nat64Embedded(address: string): string | null {
  const b = ipv6Bytes(address);
  if (!b) return null;
  const wellKnown = b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b;
  if (!wellKnown) return null;
  const isWkp = b.slice(4, 12).every((x) => x === 0);
  const isLocalUse = b[4] === 0 && b[5] === 1;
  if (!isWkp && !isLocalUse) return null;
  return b.slice(12, 16).join('.');
}

function isAllowed(name: string, address: string, type: 'ipv4' | 'ipv6', policy: TargetPolicy): boolean {
  if (policy.allowRanges.check(address, type)) return true;
  return (policy.allowHosts.get(name) ?? []).some((list) => list.check(address, type));
}

/** Why SkillForge will not connect to this address for this host name, or null when it may. */
export function blockedAddressReason(hostname: string, address: string, policy: TargetPolicy): string | null {
  const { address: a, type } = unmap(address);
  if (!isIP(a)) return `${address} is not an IP address`;
  if (NEVER.check(a, type)) return `${hostname} points to ${a}, a link-local, metadata or reserved address`;
  const name = hostname.toLowerCase();
  const privateReason = (shown: string) =>
    `${hostname} points to ${shown}, a private or internal address. Ask the server administrator to add it to WEBHOOK_ALLOW_PRIVATE_HOSTS if it is a company system.`;
  // A NAT64 address reaches the IPv4 address inside it: that address must pass the same checks.
  const inner = type === 'ipv6' ? nat64Embedded(a) : null;
  if (inner) {
    if (NEVER.check(inner, 'ipv4')) return `${hostname} points to ${a} (${inner}), a link-local, metadata or reserved address`;
    if (PRIVATE.check(inner, 'ipv4') && !isAllowed(name, inner, 'ipv4', policy)) return privateReason(`${a} (${inner})`);
  }
  if (!PRIVATE.check(a, type)) return null;
  if (policy.allowLocalhost && LOCAL_NAMES.has(name)) return null;
  if (isAllowed(name, a, type, policy)) return null;
  return privateReason(a);
}

/**
 * True for a public address: one that is neither never-allowed nor private (NAT64 addresses count as
 * private). Only receivers on public addresses get their reply shown to admins (security review finding 2):
 * an internal system's reply could reveal internal details.
 */
export function isPublicAddress(address: string): boolean {
  const { address: a, type } = unmap(address);
  if (!isIP(a)) return false;
  return !NEVER.check(a, type) && !PRIVATE.check(a, type) && !(type === 'ipv6' && nat64Embedded(a));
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
