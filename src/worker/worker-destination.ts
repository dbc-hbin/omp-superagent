import { isIPv6 } from "node:net";

/** Pin the byte transport as part of the enrollment; never interpret SSH options or shell words. */
export function parseWorkerDestination(value: string) {
  if (value.length > 320) return;
  const match = /^(tailscale:\/\/)?([A-Za-z0-9_][\w.-]*)@(?:([A-Za-z0-9][\w.-]*)|\[([A-Fa-f0-9:.]+)\])(?::([1-9][0-9]{0,4}))?(?![\s\S])/.exec(value);
  if (!match) return;
  const [, tailnet, user, hostname, ipv6, port] = match;
  if ((ipv6 && !isIPv6(ipv6)) || (port && Number(port) > 65535)) return;
  return { login: `${user}@${hostname ?? ipv6}`, port, tailnet: !!tailnet };
}
