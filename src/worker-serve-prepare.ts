// Private one-shot input from the Rust worker transport, not SSH stdio.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { directWorkerPaths, readDirectWorkerPolicy } from "./worker/worker-direct";
import { readWorkerPolicy } from "./worker/worker-enrollment";
import { WorkerRefusal } from "./worker/worker-request";
import { prepareWorker } from "./worker/worker-service";
import { WORKER_HEADER_BYTES } from "./worker/worker-wire";

const [path, mode, ...extra] = process.argv.slice(2);
const direct = mode === "--direct";
if (!path || extra.length || (mode !== undefined && !direct)
  || (!direct && process.env.SSH_ORIGINAL_COMMAND !== "omp-sa-worker-v1"))
  throw new WorkerRefusal("Worker serve requires the enrolled SSH forced command");
const policy = direct
  ? path === directWorkerPaths(homedir()).path ? readDirectWorkerPolicy(homedir()) : undefined
  : readWorkerPolicy(homedir(), path);
if (!policy) throw new WorkerRefusal("The direct worker policy is missing");
const input = readFileSync(0); // The Rust parent writes one bounded header and closes this private pipe.
if (!input.length || input.length > WORKER_HEADER_BYTES || input.indexOf(10) !== input.length - 1)
  throw new WorkerRefusal("Invalid private worker admission input");
const preparation = await prepareWorker(policy, input.subarray(0, -1));
await new Promise<void>((resolve, reject) => {
  process.stdout.write(JSON.stringify(preparation), error => error ? reject(error) : resolve());
});
