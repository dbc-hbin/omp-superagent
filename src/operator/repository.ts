import { realpathSync } from "node:fs";
import { gitInfo } from "@oh-my-pi/pi-natives/vcs";

/** Discover this cwd's repository, never a repository selected by the launcher's Git environment. */
export function repositoryRoot(cwd: string): string | null {
  const repo = gitInfo(cwd);
  return repo ? realpathSync(repo.repoRoot) : null;
}
