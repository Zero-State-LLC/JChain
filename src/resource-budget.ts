import { sha256Hex } from "./credential";

// Failed later checks do not refund admission: they also consume resources.
export async function budget(env: Env, identity: string, purpose: string, amount: number, limit: number, seconds: number): Promise<boolean> {
  return env.QUOTA.getByName(`security:${identity}`).consumeBudget(purpose, amount, limit, seconds);
}
export async function oauthAdmission(env: Env, request: Request): Promise<boolean> {
  const ip = request.headers.get("cf-connecting-ip");
  const source = ip ? await sha256Hex(ip) : "unknown";
  return await budget(env, `oauth:source:${source}`, "minute", 1, 20, 60)
    && await budget(env, "oauth:global", "minute", 1, 200, 60)
    && await budget(env, "oauth:global", "day", 1, 5000, 86400);
}

export async function chargeStaged(env: Env, id: string, bytes: number, limit: number): Promise<boolean> {
  const result = await env.QUOTA.getByName("global").chargeOnce(`connector-staged:${id}`, [
    {key:"r2_bytes", amount:bytes, limit, reset_at:null, counter:"r2_bytes"},
  ]);
  return result.ok;
}
export async function refundStaged(env: Pick<Env,"QUOTA">, id: string, bytes: number): Promise<void> {
  const quota = env.QUOTA.getByName("global");
  // Pre-upgrade staging rows were never charged; do not refund unrelated assets.
  const key = `connector-staged:${id}`;
  if ((await quota.peek([key]))[key] !== 1) return;
  await quota.refundOnce(`connector-refunded:${id}`, [{key:"r2_bytes",amount:bytes}]);
}
export async function refundStagedBatch(
  env: Pick<Env, "QUOTA">,
  items: Array<{ id: string; bytes: number }>,
): Promise<void> {
  if (items.length === 0) return;
  await env.QUOTA.getByName("global").refundStagedBatch(items);
}
