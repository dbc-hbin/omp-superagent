import { realpathSync } from "node:fs";
import { sep } from "node:path";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import { readManagedUlwPackage } from "./managed-super";
import { superkitWorkflows } from "./superkit-skills";

const supportedCommands = [
  "super", "superstack", "ulw", ...superkitWorkflows.flatMap(([command, legacy]) => [command, legacy]),
] as const;
type ManagedPackage = ReturnType<typeof readManagedUlwPackage>;
type ExtensionRunner = NonNullable<AgentSession["extensionRunner"]>;
type LoadedExtension = ReturnType<ExtensionRunner["getLoadedExtensions"]>[number];

// A session keeps its selected immutable revision. Cache file identities, not
// the active inventory or command winners, which can change in the live runner.
const selectedPackages = new WeakMap<AgentSession, ManagedPackage>();
const resolvedFiles = new WeakMap<LoadedExtension, string>();

function sessionPackage(session: AgentSession, path: string): ManagedPackage {
  const previous = selectedPackages.get(session);
  if (previous?.packagePath === path) return previous;
  const selected = readManagedUlwPackage(path);
  selectedPackages.set(session, selected);
  return selected;
}

function liveRunner(session: AgentSession): ExtensionRunner | undefined {
  const runner = session.extensionRunner;
  return runner && typeof runner.getLoadedExtensions === "function" && typeof runner.isExtensionActive === "function"
    ? runner : undefined;
}

function activeManagedExtensions(runner: ExtensionRunner, { packagePath, extensionFiles }: ManagedPackage) {
  return runner.getLoadedExtensions().flatMap(extension => {
    if (!extension.resolvedPath.startsWith(packagePath + sep) || !runner.isExtensionActive(extension.path)) return [];
    let file = resolvedFiles.get(extension);
    if (file === undefined) {
      file = realpathSync(extension.resolvedPath);
      resolvedFiles.set(extension, file);
    }
    return extensionFiles.includes(file) ? [{ file, extension }] : [];
  });
}

/** Inspect this stock session's bound factories, not a second SDK loader or launch argv. */
export async function verifyHostSuperkit(session: AgentSession, selected: string | undefined): Promise<string> {
  if (!selected) throw new Error("Managed omp-superkit launch path is missing");
  const managed = sessionPackage(session, selected);
  const missingModule = () => {
    const runner = liveRunner(session);
    if (!runner) throw new Error("Installed OMP cannot report its active extensions");
    const active = new Set(activeManagedExtensions(runner, managed).map(({ file }) => file));
    return managed.extensionFiles.find(file => !active.has(file));
  };
  let missing = missingModule();
  if (missing && session.hasPendingDeferredExtensions) {
    await session.loadDeferredExtensions();
    missing = missingModule();
  }
  if (missing) throw new Error(`Managed omp-superkit extension is not active: ${missing}`);
  return managed.packagePath;
}

/** Only attest dispatch winners owned by active manifest modules. */
export function managedSuperkitCommandNames(session: AgentSession, verifiedPackagePath: string): readonly string[] {
  const runner = liveRunner(session);
  if (!runner || typeof runner.getCommand !== "function") return [];
  const active = activeManagedExtensions(runner, sessionPackage(session, verifiedPackagePath));
  return supportedCommands.filter(name => {
    const winner = runner.getCommand(name);
    return winner !== undefined && active.some(({ extension }) => extension.commands.get(name) === winner);
  });
}
