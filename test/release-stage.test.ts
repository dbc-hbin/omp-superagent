import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { chmod, lstat, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { installedReleaseRoot, releaseRoot, stageRelease } from "../src/gateway/release-stage";

const version = "9.8.7";
const officialUrl = `https://github.com/dbc-hbin/omp-superagent/releases/download/v${version}/omp-superagent-${version}.tgz`;
const assetUrl = "https://release-assets.githubusercontent.com/github-production-release-asset/fixture?signature=example";
const platform = `${process.platform}-${process.arch}`;
const gateway = `gateway/bin/omp-gateway-${platform}`;
const owner = `host-owner/bin/omp-host-owner-${platform}`;
const temporary: string[] = [];

async function privateState() {
  const path = await mkdtemp(join(tmpdir(), "omp-release-test-"));
  temporary.push(path);
  return path;
}

async function makeRemovable(path: string) {
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true }))
    if (entry.isDirectory()) await makeRemovable(join(path, entry.name));
}

afterEach(async () => {
  mock.restore();
  for (const path of temporary.splice(0)) {
    await makeRemovable(path);
    await rm(path, { force: true, recursive: true });
  }
});

function mockFetch(implementation: (...args: Parameters<typeof fetch>) => Promise<Response>) {
  return spyOn(globalThis, "fetch").mockImplementation(Object.assign(implementation, { preconnect: fetch.preconnect }));
}

function nativeHeader() {
  const data = Buffer.alloc(32);
  if (process.platform === "darwin") {
    data.writeUInt32LE(0xfeedfacf, 0);
    data.writeUInt32LE(process.arch === "arm64" ? 0x0100000c : 0x01000007, 4);
    data.writeUInt32LE(2, 12);
  } else {
    data.writeUInt32LE(0x464c457f, 0);
    data[4] = 2;
    data[5] = 1;
    data.writeUInt16LE(2, 16);
    data.writeUInt16LE(process.arch === "arm64" ? 183 : 62, 18);
  }
  return data;
}

function tarEntry(path: string, body: Buffer, mode: number, link?: string) {
  const header = Buffer.alloc(512);
  header.write(`package/${path}`);
  header.write(mode.toString(8).padStart(7, "0"), 100);
  header.write(body.length.toString(8).padStart(11, "0"), 124);
  header.fill(32, 148, 156);
  header.write(link ? "2" : "0", 156);
  if (link) header.write(link, 157);
  header.write("ustar\0", 257);
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0", 148);
  return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512)]);
}

function fixture(extra: Buffer[] = []) {
  const manifest = { name: "omp-superagent", version, engines: { bun: ">=1.4.4" }, scripts: { postinstall: "exit 1" } };
  const archive = new Uint8Array(gzipSync(Buffer.concat([
    tarEntry("package.json", Buffer.from(JSON.stringify(manifest)), 0o644),
    tarEntry("src/cli.ts", Buffer.from("export {};\n"), 0o644),
    tarEntry(gateway, nativeHeader(), 0o755),
    tarEntry(owner, nativeHeader(), 0o755),
    ...extra,
    Buffer.alloc(1024),
  ])));
  return { archive, target: { version, sha256: Bun.CryptoHasher.hash("sha256", archive, "hex") } };
}

test("stages the verified release atomically and reuses it without downloading or running install scripts", async () => {
  const state = await privateState();
  const { archive, target } = fixture();
  const urls: string[] = [];
  const fetchMock = mockFetch(async (url, init) => {
    urls.push(String(url));
    expect(init?.redirect).toBe("manual");
    expect(await readdir(join(state, "releases"))).not.toContain(`${version}-${target.sha256}`);
    return String(url) === officialUrl ? Response.redirect(assetUrl, 302) : new Response(archive);
  });
  const root = releaseRoot(state, target);
  expect(await stageRelease(state, target)).toBe(root);
  expect(urls).toEqual([officialUrl, assetUrl]);
  expect((await lstat(root)).mode & 0o777).toBe(0o500);
  expect((await lstat(join(root, gateway))).mode & 0o777).toBe(0o500);
  expect(await readdir(join(state, "releases"))).toEqual([`${version}-${target.sha256}`]);
  fetchMock.mockClear();
  expect(await stageRelease(state, target)).toBe(root);
  expect(await installedReleaseRoot(state, target)).toBe(await realpath(root));
  expect(fetchMock).not.toHaveBeenCalled();
});

test("a wrong digest cannot publish a release", async () => {
  const state = await privateState();
  const { target } = fixture();
  mockFetch(async () => new Response("not a tar archive"));
  await expect(stageRelease(state, target)).rejects.toThrow("SHA-256 mismatch");
  expect(await readdir(join(state, "releases"))).toEqual([]);
});

test("an external archive link cannot change files outside the staged release", async () => {
  const state = await privateState();
  const outside = join(state, "outside");
  await writeFile(outside, "untouched");
  const { target, archive } = fixture([tarEntry("docs/link", Buffer.alloc(0), 0o644, "../../../../outside")]);
  mockFetch(async () => new Response(archive));
  await expect(stageRelease(state, target)).rejects.toThrow("unresolved link");
  expect(await readFile(outside, "utf8")).toBe("untouched");
  expect(await readdir(join(state, "releases"))).toEqual([]);
});
