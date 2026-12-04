import { expect, test } from "bun:test";
import { lstat, mkdtempDisposable, readlink, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectInstalledOmp } from "../src/omp/installed-omp";
import { updateOmp } from "../src/operator/omp-update";

const asset = `omp-${process.platform}-${process.arch}`;
function artifact(version: string, { incompatible = false, corrupt = false, oversized = false } = {}) {
  const sha256 = (content: string) => new Bun.CryptoHasher("sha256").update(content).digest("hex");
  const bytes = `#!/bin/sh
case "$*" in
  "--version") printf '%s\\n' 'omp/${version}';;
  "--help") printf '%s\\n' '--mode ${incompatible ? "text" : "rpc-ui"} --resume FILE --extension FILE --model ID';;
  "ps --help") printf '%s\\n' '--signal SIGNAL';;
  *) exit 79;;
esac
`;
  const payload = oversized ? bytes + "\n" : corrupt ? bytes.replace("exit 79", "exit 78") : bytes;
  const url = `https://github.com/can1357/oh-my-pi/releases/download/v${version}/${asset}`;
  return async (address: string) => {
    if (address === "https://api.github.com/repos/can1357/oh-my-pi/releases/latest")
      return Response.json({ tag_name: `v${version}`, prerelease: false, draft: false,
        assets: [{ name: asset, browser_download_url: url, size: Buffer.byteLength(bytes), digest: `sha256:${sha256(bytes)}` }] });
    if (address === url) return new Response(payload);
    throw new Error(`Unexpected download: ${address}`);
  };
}

test("a new Host can follow the updated executable link without replacing the old version", async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), "omp-sa-omp-update-"));
  const active = join(root.path, "omp");
  await updateOmp(root.path, artifact("30.0.1"));
  const old = join(root.path, await readlink(active));
  const previous = await lstat(old);
  expect((await inspectInstalledOmp([active])).version).toBe("30.0.1");

  const upgrade = artifact("30.0.2");
  await expect(updateOmp(root.path, upgrade)).resolves.toMatchObject({ status: "selected", executable: active, version: "30.0.2" });
  expect((await inspectInstalledOmp([active])).version).toBe("30.0.2");
  expect((await lstat(old)).ino).toBe(previous.ino);
  expect((await inspectInstalledOmp([old])).version).toBe("30.0.1");
  const published = await lstat(active);
  await expect(updateOmp(root.path, upgrade)).resolves.toMatchObject({ status: "current", version: "30.0.2" });
  expect((await lstat(active)).ino).toBe(published.ino);
});

test.each([
  { version: "30.0.2", options: { corrupt: true }, error: "SHA-256 mismatch" },
  { version: "30.0.2", options: { oversized: true }, error: "exceeded its advertised size" },
  { version: "30.0.2", options: { incompatible: true }, error: "public stdio RPC (rpc-ui)" },
  { version: "30.0.0", options: {}, error: "Refusing OMP downgrade" },
])("a refused update ($error) leaves the active executable unchanged", async ({ version, options, error }) => {
  await using root = await mkdtempDisposable(join(tmpdir(), "omp-sa-omp-update-"));
  const active = join(root.path, "omp");
  await updateOmp(root.path, artifact("30.0.1"));

  await expect(updateOmp(root.path, artifact(version, options))).rejects.toThrow(error);
  expect((await inspectInstalledOmp([active])).version).toBe("30.0.1");
});

test("overlapping updates cannot replace the selected executable out of order", async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), "omp-sa-omp-update-"));
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const newest = artifact("30.0.2");
  const running = updateOmp(root.path, async url => {
    entered.resolve();
    await resume.promise;
    return newest(url);
  });
  try {
    await Promise.race([entered.promise, running]);
    await expect(updateOmp(root.path, artifact("30.0.1"))).rejects.toThrow("Another OMP update is in progress");
  } finally {
    resume.resolve();
    await running;
  }
  expect((await inspectInstalledOmp([join(root.path, "omp")])).version).toBe("30.0.2");
});

test("a symlink to another install directory is not an update target", async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), "omp-sa-omp-update-"));
  const alias = join(root.path, "alias");
  await symlink(root.path, alias);
  await expect(updateOmp(`${alias}/`, artifact("30.0.1"))).rejects.toThrow("must be private, owned, and not a symlink");
});
