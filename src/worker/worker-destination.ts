import { isIPv6 } from "node:net";

/** Choose the SSH login and optional port without interpreting options or shell words. */
function parseDestination(value: string, direct: boolean) {
  if (value.length > 320) return;
  const match = /^(tailscale:\/\/)?(?:([A-Za-z0-9_][\w.-]*)@)?(.+)(?![\s\S])/.exec(value);
  if (!match) return;
  const [, tailnet, user, address] = match;
  if ((direct ? tailnet : !user) || !address) return;
  const login = (host: string) => user ? `${user}@${host}` : host;
  if (direct && isIPv6(address)) return { login: login(address), port: undefined, tailnet: false };
  const host = /^(?:([A-Za-z0-9][\w.-]*)|\[([A-Fa-f0-9:.]+)\])(?::([1-9][0-9]{0,4}))?(?![\s\S])/.exec(address);
  if (!host) return;
  const [, hostname, ipv6, port] = host;
  if ((ipv6 && !isIPv6(ipv6)) || (port && Number(port) > 65535)) return;
  return { login: login(hostname ?? ipv6), port, tailnet: !!tailnet };
}

export function parseWorkerDestination(value: string) {
  return parseDestination(value, false);
}

/** Ordinary SSH also accepts aliases and bare IPv6 literals without a port. */
export function parseDirectWorkerDestination(value: string) {
  return parseDestination(value, true);
}

/** The operator's remote command line for `omp-sa` (for example `~/.bun/bin/omp-sa`), run by the login shell. */
export function validRemoteCommand(value: string): boolean {
  return value.trim() === value && value.length > 0 && value.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(value);
}

/** An operator-written path is lexical data until the selected worker resolves it. */
export function validWorkerDirectory(value: string): boolean {
  if (value.length > 4096 || /[\\\u0000-\u001f\u007f]/u.test(value)) return false;
  if (value === "/" || value === "~") return true;
  if (!value.startsWith("/") && !value.startsWith("~/")) return false;
  return value.slice(value.startsWith("/") ? 1 : 2).split("/").every(part =>
    part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}
