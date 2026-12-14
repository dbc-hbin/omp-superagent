import { lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { settingsCapability, type Settings as DiscoveredSettings } from "@oh-my-pi/pi-coding-agent/capability/settings";
import { cfgDisabledProviders, cfgModelPresets, cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { cfgDefaultThinkingLevel } from "@oh-my-pi/pi-coding-agent/session/settings";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { getAgentDbPath, getProjectAgentDir, MAIN_CONFIG_FILENAMES, normalizePathForComparison } from "@oh-my-pi/pi-utils/dirs";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { expandTilde } from "@oh-my-pi/pi-utils/path";
import { IsStandardObject as isRecord } from "@sinclair/typebox/value";

async function isPresent(path: string): Promise<boolean> {
  try { await stat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** A read-only native load deliberately cannot settle unmigrated global storage. */
export async function hasUnresolvedNativeLegacy(agentDir: string): Promise<boolean> {
  for (const filename of MAIN_CONFIG_FILENAMES) {
    if (await isPresent(join(agentDir, filename))) return false;
  }
  return (await Promise.all([
    isPresent(join(agentDir, "settings.json")), isPresent(getAgentDbPath(agentDir)),
  ])).some(Boolean);
}

/**
 * Before a global fallback, distinguish an absent native project settings.json
 * from one native discovery silently omitted or rejected. Settings already
 * handles strict project YAML read and parse errors.
 */
export async function hasUnresolvedNativeProjectSettings(settings: Settings): Promise<boolean> {
  const provider = "native";
  if (cfgDisabledProviders.get(settings).includes(provider)) return false;
  const cwd = resolve(settings.getCwd());
  // Native discovery treats the home directory as user scope only.
  if (normalizePathForComparison(cwd) === normalizePathForComparison(homedir())) return false;
  const file = join(getProjectAgentDir(cwd), "settings.json");
  try {
    // Inspect the entry itself so a dangling settings symlink is not treated as absent.
    await lstat(file);
  } catch (error) {
    return !isEnoent(error);
  }
  const { items } = await loadCapability<DiscoveredSettings>(settingsCapability.id, {
    cwd, agentDir: settings.getAgentDir(), providers: [provider], includeDisabledProviders: true,
  });
  return !items.some(item => item.level === "project" && item.path === file);
}

function nativeSettingsOptions(settings: Settings) {
  const cwd = settings.getCwd();
  const configFiles = settings.getConfigFiles();
  // Stock loading prepends PI_CONFIG_FILES itself. Do not replay that prefix
  // twice, which would merge array-valued overlays twice as well.
  const environmentFiles = (process.env.PI_CONFIG_FILES?.split(delimiter).filter(Boolean) ?? [])
    .map(file => resolve(cwd, expandTilde(file)));
  if (environmentFiles.some((file, index) => configFiles[index] !== file)) {
    throw new Error("Native config overlay environment changed after the scope was loaded");
  }
  return {
    cwd, agentDir: settings.getAgentDir(),
    configFiles: configFiles.slice(environmentFiles.length), overrides: settings.mirrorState().overrides,
  };
}

export function readNativeSettings(settings: Settings): Promise<Settings> {
  return Settings.loadReadOnly(nativeSettingsOptions(settings));
}

type GlobalEdit = {
  path: "memory.backend" | "modelRoles" | "modelRoles.default" | "defaultThinkingLevel" | `modelPresets.${string}`;
  value: unknown;
  /** Preset creation never replaces a global entry or a higher-layer owner. */
  ifMissing?: boolean;
};

function valueAt(record: unknown, path: readonly string[]): unknown {
  for (const segment of path) {
    record = isRecord(record) && Object.hasOwn(record, segment) ? record[segment] : undefined;
  }
  return record;
}

async function globalConfigLockPath(settings: Settings): Promise<string> {
  const agentDir = await realpath(settings.getAgentDir());
  for (const filename of MAIN_CONFIG_FILENAMES) {
    try { return await realpath(join(agentDir, filename)); }
    catch (error) { if (!isEnoent(error)) throw error; }
  }
  const file = join(agentDir, MAIN_CONFIG_FILENAMES[0]);
  try {
    if ((await lstat(file)).isSymbolicLink()) throw new Error("Native global config symlink has no target");
  } catch (error) { if (!isEnoent(error)) throw error; }
  return file;
}

/**
 * Application-owned edits use the SDK's persisted lifecycle, setting validation,
 * per-path conflict handling and native write lock. Only conditional staging
 * needs an application guard; release it before the SDK takes its save lock.
 */
export async function editNativeGlobalConfig(settings: Settings, edits: readonly GlobalEdit[],
  accept?: (actual: Settings) => boolean | Promise<boolean>): Promise<boolean[]> {
  if (!edits.length) return [];
  const baseline = settings.getGlobalSettings();
  const actual = await Settings.loadIsolated(nativeSettingsOptions(settings));
  try {
    const writePath = await globalConfigLockPath(actual);
    const applied = await withFileLock(writePath, async () => {
      if (await globalConfigLockPath(actual) !== writePath) throw new Error("Native global config destination changed during the edit");
      await actual.reloadFromDisk();
      if (accept && !await accept(actual)) return edits.map(() => false);
      const global = actual.getGlobalSettings();
      return edits.map(edit => {
        const path = edit.path.split(".");
        if (edit.ifMissing) {
          const name = path[1]!;
          if (Object.hasOwn(isRecord(global.modelPresets) ? global.modelPresets : {}, name) ||
              actual.getOwnedModelPreset(name) ||
              [actual.mirrorState().overrides, actual.mirrorState().configOverlay].some(layer =>
                isRecord(layer.modelPresets) && Object.hasOwn(layer.modelPresets, name))) return false;
        } else if (!Bun.deepEquals(valueAt(global, path), valueAt(baseline, path))) return false;
        if (path[0] === "modelPresets") {
          actual.writeEntry(cfgModelPresets, path[1]!, edit.value);
        } else if (edit.path === "modelRoles.default") {
          actual.writeEntry(cfgModelRoles, "default", edit.value);
        } else {
          const setting = edit.path === "memory.backend" ? cfgMemoryBackend
            : edit.path === "modelRoles" ? cfgModelRoles : cfgDefaultThinkingLevel;
          if (edit.value === undefined) actual.unsetGlobalValue(setting);
          else actual.writeValue(setting, edit.value, "global");
        }
        return true;
      });
    });
    await actual.flush();
    await actual.reloadFromDisk();
    const persisted = actual.getGlobalSettings();
    return edits.map((edit, index) => applied[index] === true &&
      Bun.deepEquals(valueAt(persisted, edit.path.split(".")), edit.value));
  } finally {
    actual.cancelPendingSaves();
  }
}
