import { expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { files as packageFiles } from "../package.json";

const root = join(import.meta.dir, "..");
const oracleRoot = join(root, "test", "oracles");
const tokenOwningSdks = [
  "discord.js", "@discordjs/rest", "@discordjs/ws", "@discordjs/voice",
  "@slack/web-api", "@slack/socket-mode", "grammy",
] as const;
const ts = new Bun.Transpiler({ loader: "ts" });
const tsx = new Bun.Transpiler({ loader: "tsx" });

function crossedBoundary(importer: string, specifier: string, kind: string) {
  if (importer === join(root, "src/gateway/telegram-sdk.ts") && specifier === "grammy/web" && kind === "import-statement")
    return; // The native Gateway owns this bounded, single-request SDK child.
  const packagePath = specifier.replace(/[?#].*$/, "");
  if (tokenOwningSdks.some(sdk => packagePath === sdk || packagePath.startsWith(`${sdk}/`))) {
    return "messenger SDK: use the native Gateway";
  }
  if (specifier.startsWith("./") || specifier.startsWith("../") || isAbsolute(specifier) || specifier.startsWith("file:")) {
    const target = fileURLToPath(new URL(specifier, pathToFileURL(importer)));
    if (target === oracleRoot || target.startsWith(`${oracleRoot}${sep}`)) {
      return "test oracle: use the native Gateway";
    }
    if (relative(root, target).split(sep).includes("node_modules")) {
      return "direct node_modules path: use a package import";
    }
  }
  if (packagePath.startsWith("@oh-my-pi/")) {
    try {
      Bun.resolveSync(packagePath, dirname(importer));
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return "unresolvable OMP path: use a published package export";
    }
  }
}

function crossings(importer: string, source: string) {
  const parser = importer.endsWith(".tsx") ? tsx : ts;
  // Bun reports runtime edges, including re-exports and literal dynamic imports,
  // but deliberately erases type-only edges and cannot resolve computed imports.
  return parser.scanImports(source.replace(/^#![^\n]*/, "")).flatMap(({ kind, path }) => {
    const boundary = crossedBoundary(importer, path, kind);
    return boundary ? [{ path, kind, boundary }] : [];
  });
}

test("shipped TypeScript uses the native Gateway and public OMP package paths", () => {
  const shipped = new Set<string>();
  for (const entry of packageFiles) {
    const directory = statSync(join(root, entry), { throwIfNoEntry: false })?.isDirectory();
    const glob = new Bun.Glob(directory ? join(entry, "**/*.{ts,tsx,mts,cts}") : entry);
    for (const path of glob.scanSync({ cwd: root, onlyFiles: true, dot: true })) {
      if (/\.(?:[cm]?ts|tsx)$/.test(path)) shipped.add(path);
    }
  }

  const violations = [...shipped].sort().flatMap(file => {
    const path = join(root, file);
    return crossings(path, readFileSync(path, "utf8"))
      .map(edge => `${file}: ${edge.kind} ${JSON.stringify(edge.path)} (${edge.boundary})`);
  });
  expect(violations).toEqual([]);
});

test.each([
  ["Discord SDK behind a CLI shebang", '#!/usr/bin/env bun\nimport { Client } from "discord.js";',
    [{ path: "discord.js", kind: "import-statement", boundary: "messenger SDK: use the native Gateway" }]],
  ["Slack SDK subpath in a dynamic import", 'await import("@slack/web-api/dist/index");',
    [{ path: "@slack/web-api/dist/index", kind: "dynamic-import", boundary: "messenger SDK: use the native Gateway" }]],
  ["Telegram SDK in a literal require", 'require("grammy");',
    [{ path: "grammy", kind: "require-call", boundary: "messenger SDK: use the native Gateway" }]],
  ["Telegram Web SDK outside its native transport child", 'import { Api } from "grammy/web";',
    [{ path: "grammy/web", kind: "import-statement", boundary: "messenger SDK: use the native Gateway" }]],
  ["oracle behind a normalized re-export path", 'export { SlackMessenger } from "../test/./oracles/bun-gateway/slack";',
    [{ path: "../test/./oracles/bun-gateway/slack", kind: "import-statement", boundary: "test oracle: use the native Gateway" }]],
  ["physical OMP install path", 'await import("../node_modules/@oh-my-pi/pi-coding-agent/src/config/settings.ts");',
    [{ path: "../node_modules/@oh-my-pi/pi-coding-agent/src/config/settings.ts", kind: "dynamic-import", boundary: "direct node_modules path: use a package import" }]],
  ["OMP source layout masquerading as a package subpath", 'await import("@oh-my-pi/pi-coding-agent/src/config/settings.ts");',
    [{ path: "@oh-my-pi/pi-coding-agent/src/config/settings.ts", kind: "dynamic-import", boundary: "unresolvable OMP path: use a published package export" }]],
  ["the published OMP export and erased public types", `
    import type { Message } from "discord-api-types/v10";
    import { type KnownBlock } from "@slack/types";
    type Update = import("grammy/types").Update;
    type Tools = import("@oh-my-pi/pi-ai").ToolCall;
    await import("@oh-my-pi/pi-coding-agent/config/settings");
    const example = 'import("discord.js")';
  `, []],
] as const)("recognizes the boundary for %s", (_description, source, expected) => {
  expect(crossings(join(root, "src", "architecture-example.ts"), source)).toEqual([...expected]);
});

test("the native Telegram child only imports its approved public SDK entry", () => {
  expect(crossings(join(root, "src/gateway/telegram-sdk.ts"), `
    import { Api } from "grammy/web";
    import { Client } from "discord.js";
    await import("grammy/web");
  `)).toEqual([
    { path: "discord.js", kind: "import-statement", boundary: "messenger SDK: use the native Gateway" },
    { path: "grammy/web", kind: "dynamic-import", boundary: "messenger SDK: use the native Gateway" },
  ]);
});
