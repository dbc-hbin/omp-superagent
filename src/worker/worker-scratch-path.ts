// A valid home-relative path for older HEAD readers, deliberately inside the
// worker's protected state tree. It never names the allocated physical cwd.
const prefix = "~/.omp-sa-worker/empty-workspaces/";

export function workerScratchRequest(laneId: string): string {
  return `${prefix}${laneId}`;
}

export function workerScratchLaneId(requested: string): string | undefined {
  if (!requested.startsWith(prefix)) return undefined;
  const id = requested.slice(prefix.length);
  return /^lane-[A-Za-z0-9_-]{1,48}(?![\s\S])/u.test(id) ? id : undefined;
}
