/** Enrollment pins the full destination, including a non-default OpenSSH port.
 * SSH config aliases and arbitrary client options are not part of this syntax. */
export function parseWorkerDestination(value: string) {
  if (value.length > 320) return;
  const match = /^([A-Za-z0-9_][\w.-]*@[A-Za-z0-9][\w.-]*)(?::([1-9][0-9]{0,4}))?(?![\s\S])/.exec(value);
  if (!match?.[1]) return;
  const port = match[2];
  if (port && Number(port) > 65535) return;
  return { login: match[1], port };
}

/** A direct worker uses the operator's own SSH client configuration, so a
 * `~/.ssh/config` alias (e.g. a Tailscale host) or `user@host` is accepted.
 * It must not begin with `-` or carry spaces, so it can never become an SSH option. */
export function parseDirectWorkerDestination(value: string) {
  if (value.length > 320) return;
  const match = /^((?:[A-Za-z0-9_][\w.-]*@)?[A-Za-z0-9][\w.-]*)(?::([1-9][0-9]{0,4}))?(?![\s\S])/.exec(value);
  if (!match?.[1]) return;
  const port = match[2];
  if (port && Number(port) > 65535) return;
  return { host: match[1], port };
}

/** The operator's remote command line for `omp-sa` (for example `~/.bun/bin/omp-sa`), run by the login shell. */
export function validRemoteCommand(value: string): boolean {
  return value.trim() === value && value.length > 0 && value.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(value);
}

/** A direct worker directory: absolute, or relative to the worker account's home (`~`, `~/src/app`). */
export function validDirectCwd(value: string): boolean {
  const absolute = value.startsWith("/") || value === "~" || value.startsWith("~/");
  const normalized = value.split("/").every((part, index) => index === 0 ? true : part !== "" && part !== "." && part !== "..");
  return absolute && value.length <= 4096 && (value === "/" || normalized) && !/[\u0000-\u001f\u007f\\]/.test(value);
}
