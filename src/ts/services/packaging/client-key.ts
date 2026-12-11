import net from "node:net";

/** The 8 groups of an IPv6 address (any spelling, embedded IPv4 allowed), or undefined when it is not one. */
function ipv6Groups(ip: string): number[] | undefined {
  if (!net.isIPv6(ip)) return undefined;
  let text = ip;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text = text.slice(0, dotted.index) + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
  }
  const [head, tail] = text.split("::");
  const parse = (part: string | undefined) => part ? part.split(":").map(group => parseInt(group, 16)) : [];
  const first = parse(head);
  if (tail === undefined) return first;
  const last = parse(tail);
  return [...first, ...Array<number>(8 - first.length - last.length).fill(0), ...last];
}

const hex4 = (group: number) => group.toString(16).padStart(4, "0");

/**
 * The key a client's quotas are counted under. Without this a host with an IPv6 /64 owns 2^64 "clients", and one
 * client reached through a dual-stack proxy owns two (`::ffff:1.2.3.4` and `1.2.3.4`).
 * IPv4-mapped IPv6 is the IPv4 address, other IPv6 is its /64 prefix in one canonical spelling, IPv4 is unchanged.
 * Anything that is not an IP address is returned as is (it is only ever a map key).
 */
export function clientKeyOf(ip: string): string {
  const groups = ipv6Groups(ip.replace(/%.*$/, ""));
  if (!groups) return ip;
  if (groups.slice(0, 5).every(group => group === 0) && groups[5] === 0xffff) {
    return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
  }
  return `${groups.slice(0, 4).map(hex4).join(":")}::/64`;
}
