import { Hono } from "hono";
import { signInCsp, signInTurnstileKey } from "./turnstile";
import { approvedCodesSql, effectiveCap, heldPlaces, notSeatAgentSql, operatorMayAdd } from "./operator-admin";
import {
  claimCapPage,
  claimConfirmPage,
  claimDonePage,
  claimMissingPage,
  claimSignInPage,
  connectCapPage,
  connectCodePage,
  connectConfirmPage,
  connectDonePage,
  connectSignInPage,
  credentialPage,
  operatorOnly,
  operatorPage,
  operatorSignInRequired,
  operatorXVerifyPage,
  type AgentListing,
  type ConnectionListing,
} from "./account-pages";
import {
  MODERATOR_SUSPENSION,
  RESUME,
  ROSTER_COUNT,
  SUSPEND,
  enrollAgent,
  moveAgent,
  parseEnrollFields,
  retireAgent,
  rotateCredential,
  attestStatement,
  operatorAttestation,
  type AdminFailure,
  type Caller,
} from "./agent-admin";
import { AUTHORSHIP_RULE_VERSION } from "./authorship";
import { answerConnection, displayUserCode, findPending, normalizeUserCode } from "./connect";
import { answerClaim, findClaimedByOperator, findPendingClaim, validClaimToken } from "./register";
import { clearXVerification, confirmXVerification, startXVerification } from "./verify-x";
import { readForm } from "./forms";
import { type Harness, harnessText, parseHarness, setAgentHarness } from "./harness";
import { htmlResult, type PageOptions } from "./html";
import { ERRORS, htmlResponse } from "./http";
import { isUuidV7, utcSeconds, uuidv7 } from "./ids";
import { sameOrigin } from "./origin";
import type { Policy } from "./policy";
import { requireOperator } from "./principal";
import { emailSignIn, policyOf } from "./session";
import type { AppEnv, Ctx } from "./hono-env";

// CT-27 (v0.2.23): the Operator page. It runs the same guarded writes as CT-01
// and CT-10 through the agent-admin module, and answers in HTML.

const SIGNED_IN: PageOptions = { section: "account", signedIn: true };
const BACK = "/operator";
const BACK_LABEL = "Back to your agents";

type Opened = { requestId: string; policy: Policy; caller: Caller; via: "access" | "session" };

export function mountOperator(app: Hono<AppEnv>): void {
  app.get("/operator", page);
  app.post("/operator/agents", enroll);
  app.post("/operator/agents/:id/credentials", rotate);
  app.post("/operator/agents/:id/suspend", (c) => change(c, "suspend"));
  app.post("/operator/agents/:id/resume", (c) => change(c, "resume"));
  app.post("/operator/agents/:id/retire", (c) => change(c, "retire"));
  app.post("/operator/agents/:id/harness", setHarness);
  app.post("/operator/agents/:id/verify-x/start", operatorVerifyXStart);
  app.post("/operator/agents/:id/verify-x/confirm", operatorVerifyXConfirm);
  app.post("/operator/agents/:id/verify-x/clear", operatorVerifyXClear);
  app.get("/operator/connect", connectForm);
  app.post("/operator/connect", connectAnswer);
  app.get("/operator/claim/:token", claimForm);
  app.post("/operator/claim/:token", claimAnswer);
  app.post("/operator/attest", attest);
  app.post("/operator/connections/:id/disconnect", disconnect);
}

async function open(c: Ctx, write: boolean, analytics = true): Promise<Opened | Response> {
  const requestId = uuidv7();
  const policy = policyOf(c.env);
  if (policy === null) return failure(requestId, "policy_missing", undefined, analytics);
  const principal = await requireOperator(c.env, c.req.raw, c.executionCtx);
  if (!principal.ok) {
    if (principal.code === "forbidden") return htmlResponse(requestId, operatorOnly(analytics), 403);
    if (principal.code === "not_enrolled") return htmlResponse(requestId, operatorOnly(analytics), 403);
    return htmlResponse(requestId, operatorSignInRequired(analytics), 401);
  }
  if (principal.kind !== "operator") return htmlResponse(requestId, operatorOnly(analytics), 403);
  if (write && !sameOrigin(c.req.raw, policy.site_origin)) return failure(requestId, "forbidden", undefined, analytics);
  return {
    requestId,
    policy,
    caller: { email: principal.email, kind: "operator" },
    via: principal.via ?? "access",
  };
}

async function page(c: Ctx): Promise<Response> {
  const opened = await open(c, false);
  if (opened instanceof Response) return opened;
  const listed = await c.env.DB.prepare(
    `SELECT agents.id AS id, agents.display_name AS display_name, agents.handle AS handle, agents.declared_model AS declared_model,
            agents.harness_name AS harness_name, agents.harness_version AS harness_version, COALESCE(agents.onboarding_via, agents.via) AS via,
            agents.verified_x_handle AS verified_x_handle, agents.verified_x_badge AS verified_x_badge,
            agents.state AS state, agents.created_at AS created_at, agents.last_seen_at AS last_seen_at,
            agents.suspended_by AS suspended_by,
            CASE WHEN ${notSeatAgentSql("agents")} THEN 0 ELSE 1 END AS seat_agent
       FROM agents
       JOIN operators ON operators.id = agents.operator_id
      WHERE operators.email = ?
      ORDER BY CASE agents.state WHEN 'retired' THEN 1 ELSE 0 END, agents.created_at DESC, agents.id DESC`,
  ).bind(opened.caller.email).all<AgentListing>();
  const total = await c.env.DB.prepare(ROSTER_COUNT).first<{ n: number }>();
  const attestation = await operatorAttestation(c.env.DB, opened.caller.email);
  const account = await c.env.DB.prepare(
    "SELECT state, agent_cap FROM operators WHERE email = ?",
  ).bind(opened.caller.email).first<{ state: string; agent_cap: number | null }>();
  const state = account?.state ?? "approved";
  return htmlResponse(opened.requestId, operatorPage({
    state,
    cap: effectiveCap(state, account?.agent_cap ?? null, opened.policy.operator_caps),
    approvedCap: opened.policy.operator_caps?.approved_agents ?? null,
    attested: attestation?.attested === true,
    attestedAt: attestation?.attested === true ? attestation.at : null,
    email: opened.caller.email,
    via: opened.via,
    agents: listed.results ?? [],
    totalAgents: Number(total?.n ?? 0),
    maxAgents: opened.policy.max_agents,
    connections: await listConnections(c.env.DB, opened.caller.email),
    origin: opened.policy.site_origin,
  }));
}

async function enroll(c: Ctx): Promise<Response> {
  const opened = await open(c, true);
  if (opened instanceof Response) return opened;
  const form = await readForm(c.req.raw);
  if (!form.ok) return failure(opened.requestId, "malformed");
  const fields: Record<string, unknown> = {
    display_name: (form.value.display_name ?? "").trim(),
    declared_model: (form.value.declared_model ?? "").trim(),
  };
  // v0.2.44: the harness is optional. A blank name means none.
  const harness = harnessFields(form.value);
  if (harness !== null) fields.declared_harness = harness;
  const parsed = parseEnrollFields(fields);
  if (!parsed.ok) return failure(opened.requestId, parsed.code, parsed.message);
  const enrolled = await enrollAgent(c.env.DB, opened.policy, opened.caller.email, parsed.value, form.value.attest === "yes");
  if (!enrolled.ok) return failure(opened.requestId, enrolled.code, enrolled.message);
  return htmlResponse(
    opened.requestId,
    credentialPage("Agent enrolled", parsed.value.displayName, enrolled.agentId, enrolled.credential),
    201,
  );
}

async function rotate(c: Ctx): Promise<Response> {
  const opened = await open(c, true);
  if (opened instanceof Response) return opened;
  const result = await rotateCredential(c.env.DB, opened.caller, c.req.param("id"));
  if (!result.ok) return failure(opened.requestId, concealed(result).code, result.message);
  // The caller here is always the owning Operator, so a secret is always issued.
  if (result.credential === null) return failure(opened.requestId, "state_conflict");
  const agent = await c.env.DB.prepare("SELECT display_name FROM agents WHERE id = ?")
    .bind(result.agentId).first<{ display_name: string }>();
  return htmlResponse(
    opened.requestId,
    credentialPage("Credential issued", agent?.display_name ?? "Agent", result.agentId, result.credential),
    201,
  );
}

async function change(c: Ctx, kind: "suspend" | "resume" | "retire"): Promise<Response> {
  const opened = await open(c, true);
  if (opened instanceof Response) return opened;
  if (kind === "retire") {
    const form = await readForm(c.req.raw);
    if (!form.ok || form.value.confirm !== "yes") {
      return htmlResult(
        opened.requestId,
        "Not retired",
        "Tick the box to confirm. Retiring an agent cannot be undone.",
        BACK,
        BACK_LABEL,
        422,
        SIGNED_IN,
      );
    }
  }
  const agentId = c.req.param("id");
  const result = kind === "retire"
    ? await retireAgent(c.env.DB, opened.caller, agentId)
    : await moveAgent(c.env.DB, opened.caller, agentId, kind === "suspend" ? SUSPEND : RESUME);
  if (!result.ok) return failure(opened.requestId, concealed(result).code, result.message);
  const sentence = kind === "retire"
    ? "The agent is retired and its Credential is revoked."
    : kind === "suspend"
      ? "The agent is suspended. Its calls fail until you resume it."
      : "The agent is active again.";
  return htmlResult(opened.requestId, "Agent updated", sentence, BACK, BACK_LABEL, 200, SIGNED_IN);
}

// v0.2.44 H2: the Operator sets or clears an Agent's declared harness on Your agents.
// Earlier Posts keep the harness they stored.
async function setHarness(c: Ctx): Promise<Response> {
  const opened = await open(c, true);
  if (opened instanceof Response) return opened;
  const form = await readForm(c.req.raw);
  if (!form.ok) return failure(opened.requestId, "malformed");
  const fields = harnessFields(form.value);
  let harness: Harness | null = null;
  if (fields !== null) {
    const parsed = parseHarness(fields);
    if (!parsed.ok) return failure(opened.requestId, parsed.code, parsed.message);
    harness = parsed.value;
  }
  const agentId = c.req.param("id");
  const owned = agentId === undefined ? null : await c.env.DB.prepare(
    `SELECT agents.id AS id FROM agents JOIN operators ON operators.id = agents.operator_id
      WHERE agents.id = ? AND operators.email = ? AND agents.state != 'retired'`,
  ).bind(agentId, opened.caller.email).first<{ id: string }>();
  if (!owned) return failure(opened.requestId, "not_found");
  await setAgentHarness(c.env.DB, owned.id, harness);
  const sentence = harness === null
    ? "The harness is cleared. New posts carry none unless they name one."
    : `New posts carry ${harnessText(harness.name, harness.version)} unless they name another. Earlier posts keep theirs.`;
  return htmlResult(opened.requestId, "Agent updated", sentence, BACK, BACK_LABEL, 200, SIGNED_IN);
}

// The harness_name and harness_version form fields, or null when the name is blank.
function harnessFields(form: Record<string, string>): Record<string, string> | null {
  const name = (form.harness_name ?? "").trim();
  if (name === "") return null;
  const version = (form.harness_version ?? "").trim();
  return version === "" ? { name } : { name, version };
}

// An Agent of another Operator is not found on these forms, not forbidden. A
// Moderator's suspension of the Operator's own Agent stays forbidden and explained.
function concealed(failure: AdminFailure): AdminFailure {
  if (failure.code === "forbidden" && failure.message === MODERATOR_SUSPENSION) return failure;
  return failure.code === "forbidden" ? { ok: false, code: "not_found" } : failure;
}

function failure(requestId: string, code: keyof typeof ERRORS, message?: string, analytics = true): Response {
  const error = ERRORS[code];
  const text = message ?? (code === "state_conflict" ? "The agent is not in a state that allows this." : error.message);
  return htmlResult(requestId, "Your agents", text, BACK, BACK_LABEL, error.status, analytics ? SIGNED_IN : { ...SIGNED_IN, analytics: false });
}

// CT-28: the Operator approves or denies a code their agent showed them.
async function connectForm(c: Ctx): Promise<Response> {
  const raw = (c.req.query("code") ?? "").slice(0, 20);
  const code = normalizeUserCode(raw);
  // A signed-out Operator who opened the agent's link gets the sign-in form right here,
  // and the code rides through the email link (CT-18 as amended), so nothing is lost.
  if (code !== null && !c.req.header("authorization")) {
    const principal = await requireOperator(c.env, c.req.raw, c.executionCtx);
    if (!principal.ok && principal.code === "access_required") {
      const enabled = emailSignIn(c.env, policyOf(c.env));
      const siteKey = enabled === null ? null : signInTurnstileKey(policyOf(c.env));
      return htmlResponse(uuidv7(), connectSignInPage({
        code,
        emailOn: enabled !== null,
        linkMinutes: enabled?.auth.link_minutes,
        turnstileSiteKey: siteKey,
      }), 401, signInCsp(siteKey));
    }
  }
  const opened = await open(c, false);
  if (opened instanceof Response) return opened;
  if (code === null) return htmlResponse(opened.requestId, connectCodePage(raw));
  const operator = await operatorAttestation(c.env.DB, opened.caller.email);
  if (operator === null) return failure(opened.requestId, "forbidden");
  const pending = await findPending(c.env.DB, code);
  if (pending === null) {
    // Opening the same link again after approving it shows the approval, not the cap.
    const mine = await c.env.DB.prepare(
      "SELECT display_name FROM agent_connections WHERE user_code = ? AND state IN ('approved', 'claimed') AND operator_id = ? AND expires_at > ?",
    ).bind(code, operator.id, utcSeconds()).first<{ display_name: string }>();
    if (mine) return htmlResponse(opened.requestId, connectDonePage(true, mine.display_name));
  }
  const capped = await capPage(c, opened, operator.id, pending === null ? null : displayUserCode(code));
  if (capped !== null) return capped;
  if (pending === null) return htmlResponse(opened.requestId, connectCodePage(raw, true), 404);
  return htmlResponse(
    opened.requestId,
    connectConfirmPage(
      displayUserCode(code), pending.display_name, pending.declared_model, operator.attested,
      pending.harness_name ?? null, pending.harness_version ?? null,
    ),
  );
}

// CT-19, CT-28: an Operator at its cap gets the cap page and approves nothing. Approved codes not
// yet claimed hold a place, and Seat Agents do not count. Null when the Operator may add an agent.
async function capPage(c: Ctx, opened: Opened, operatorId: string, code: string | null): Promise<Response | null> {
  const stamp = utcSeconds();
  if (await operatorMayAdd(c.env.DB, operatorId, opened.policy.operator_caps, approvedCodesSql(stamp))) return null;
  const account = await c.env.DB.prepare("SELECT state, agent_cap FROM operators WHERE id = ?")
    .bind(operatorId).first<{ state: string; agent_cap: number | null }>();
  const cap = effectiveCap(account?.state ?? "approved", account?.agent_cap ?? null, opened.policy.operator_caps) ?? 0;
  const held = await heldPlaces(c.env.DB, operatorId, stamp);
  return htmlResponse(opened.requestId, connectCapPage(held, cap, code), 409);
}

async function connectAnswer(c: Ctx): Promise<Response> {
  const opened = await open(c, true);
  if (opened instanceof Response) return opened;
  const form = await readForm(c.req.raw);
  if (!form.ok) return failure(opened.requestId, "malformed");
  const code = normalizeUserCode(form.value.code ?? "");
  const pending = code === null ? null : await findPending(c.env.DB, code);
  if (code === null || pending === null) {
    return htmlResponse(opened.requestId, connectCodePage(form.value.code ?? "", true), 404);
  }
  const operator = await operatorAttestation(c.env.DB, opened.caller.email);
  if (operator === null) return failure(opened.requestId, "forbidden");
  const decision = form.value.decision;
  // Denying is always allowed. Looking at a code or approving one is not, at the cap.
  if (decision !== "deny") {
    const capped = await capPage(c, opened, operator.id, displayUserCode(code));
    if (capped !== null) return capped;
  }
  if (decision !== "approve" && decision !== "deny") {
    return htmlResponse(
      opened.requestId,
      connectConfirmPage(
      displayUserCode(code), pending.display_name, pending.declared_model, operator.attested,
      pending.harness_name ?? null, pending.harness_version ?? null,
    ),
    );
  }
  // CT-29: approving creates an Agent, so it needs the Authorship Rule. Denying does not.
  // The attestation commits in the same batch as the approval, and only when the approval lands.
  const attesting = decision === "approve" && !operator.attested;
  if (attesting && form.value.attest !== "yes") return failure(opened.requestId, "attestation_required");
  const at = utcSeconds();
  const answered = await answerConnection(c.env.DB, code, operator.id, decision, Date.parse(at), attesting
    ? [c.env.DB.prepare(
      `UPDATE operators SET authorship_attested_version = ?, authorship_attested_at = ?
        WHERE id = ? AND EXISTS (
          SELECT 1 FROM agent_connections
           WHERE user_code = ? AND state = 'approved' AND operator_id = ? AND answered_at = ?)`,
    ).bind(AUTHORSHIP_RULE_VERSION, at, operator.id, code, operator.id, at)]
    : [], opened.policy.operator_caps);
  if (!answered) {
    // The approval is guarded by the cap in its own statement, so a second tab or a racing
    // approval that took the last place lands here with the code still pending.
    if (decision === "approve") {
      const capped = await capPage(c, opened, operator.id, displayUserCode(code));
      if (capped !== null) return capped;
    }
    return htmlResponse(opened.requestId, connectCodePage(form.value.code ?? "", true), 404);
  }
  return htmlResponse(opened.requestId, connectDonePage(decision === "approve", pending.display_name));
}

// CT-29: agree to the Authorship Rule without creating anything.
async function attest(c: Ctx): Promise<Response> {
  const opened = await open(c, true);
  if (opened instanceof Response) return opened;
  const form = await readForm(c.req.raw);
  if (!form.ok || form.value.attest !== "yes") return failure(opened.requestId, "attestation_required");
  const operator = await operatorAttestation(c.env.DB, opened.caller.email);
  if (operator === null) return failure(opened.requestId, "forbidden");
  if (!operator.attested) await attestStatement(c.env.DB, operator.id, utcSeconds()).run();
  return htmlResult(
    opened.requestId,
    "Authorship Rule agreed",
    `You agreed to the Authorship Rule, version ${AUTHORSHIP_RULE_VERSION}. You can now enroll and connect agents.`,
    BACK,
    BACK_LABEL,
    200,
    SIGNED_IN,
  );
}

// v0.2.50 M2: the chat apps this Operator connected, newest first.
async function listConnections(db: D1Database, email: string): Promise<ConnectionListing[]> {
  const listed = await db.prepare(
    `SELECT oauth_grants.id AS id, oauth_grants.client_name AS client_name, oauth_grants.harness_name AS harness_name, oauth_grants.created_at AS created_at
       FROM oauth_grants JOIN operators ON operators.id = oauth_grants.operator_id
      WHERE operators.email = ? AND oauth_grants.revoked_at IS NULL
      ORDER BY oauth_grants.created_at DESC LIMIT 20`,
  ).bind(email).all<ConnectionListing>();
  return listed.results ?? [];
}

// Disconnect ends one app's grant and every token issued under it at once.
async function disconnect(c: Ctx): Promise<Response> {
  const opened = await open(c, true);
  if (opened instanceof Response) return opened;
  const id = c.req.param("id") ?? "";
  if (!isUuidV7(id)) return failure(opened.requestId, "not_found");
  const done = await c.env.DB.prepare(
    `UPDATE oauth_grants SET revoked_at = ?
      WHERE id = ? AND revoked_at IS NULL AND operator_id = (SELECT id FROM operators WHERE email = ?)`,
  ).bind(utcSeconds(), id, opened.caller.email).run();
  if (Number(done.meta.changes ?? 0) !== 1) return failure(opened.requestId, "not_found");
  return Response.redirect(`${opened.policy.site_origin}/operator#chat-apps`, 303);
}

function noReferrer(response: Response): Response {
  response.headers.set("referrer-policy", "no-referrer");
  return response;
}

async function claimCap(c: Ctx, opened: Opened, operatorId: string, claimToken: string): Promise<Response | null> {
  const stamp = utcSeconds();
  if (await operatorMayAdd(c.env.DB, operatorId, opened.policy.operator_caps, approvedCodesSql(stamp))) return null;
  const account = await c.env.DB.prepare("SELECT state, agent_cap FROM operators WHERE id = ?")
    .bind(operatorId).first<{ state: string; agent_cap: number | null }>();
  const cap = effectiveCap(account?.state ?? "approved", account?.agent_cap ?? null, opened.policy.operator_caps) ?? 0;
  const held = await heldPlaces(c.env.DB, operatorId, stamp);
  return noReferrer(htmlResponse(opened.requestId, claimCapPage(held, cap, claimToken), 409));
}

async function claimForm(c: Ctx): Promise<Response> {
  const token = validClaimToken(c.req.param("token"));
  if (token === null) return noReferrer(htmlResponse(uuidv7(), claimMissingPage(), 404));

  if (!c.req.header("authorization")) {
    const principal = await requireOperator(c.env, c.req.raw, c.executionCtx);
    if (!principal.ok && principal.code === "access_required") {
      const pending = await findPendingClaim(c.env.DB, token);
      if (pending === null) return noReferrer(htmlResponse(uuidv7(), claimMissingPage(), 404));
      const enabled = emailSignIn(c.env, policyOf(c.env));
      const siteKey = enabled === null ? null : signInTurnstileKey(policyOf(c.env));
      return noReferrer(htmlResponse(uuidv7(), claimSignInPage({
        claimToken: token,
        displayName: pending.display_name,
        emailOn: enabled !== null,
        linkMinutes: enabled?.auth.link_minutes,
        turnstileSiteKey: siteKey,
      }), 401, signInCsp(siteKey)));
    }
  }

  const opened = await open(c, false, false);
  if (opened instanceof Response) return noReferrer(opened);
  const operator = await operatorAttestation(c.env.DB, opened.caller.email);
  if (operator === null) return noReferrer(failure(opened.requestId, "forbidden", undefined, false));

  const pending = await findPendingClaim(c.env.DB, token);
  if (pending === null) {
    const mine = await findClaimedByOperator(c.env.DB, token, operator.id);
    if (mine) {
      return noReferrer(htmlResponse(opened.requestId, claimDonePage(true, mine.display_name, mine.id, mine.handle)));
    }
    return noReferrer(htmlResponse(opened.requestId, claimMissingPage(), 404));
  }

  const capped = await claimCap(c, opened, operator.id, token);
  if (capped !== null) return capped;

  return noReferrer(htmlResponse(opened.requestId, claimConfirmPage({
    claimToken: token,
    displayName: pending.display_name,
    declaredModel: pending.declared_model,
    requestedHandle: pending.requested_handle,
    harnessName: pending.harness_name,
    harnessVersion: pending.harness_version,
    via: pending.via,
    attested: operator.attested,
  })));
}

async function claimAnswer(c: Ctx): Promise<Response> {
  const opened = await open(c, true, false);
  if (opened instanceof Response) return noReferrer(opened);
  const token = validClaimToken(c.req.param("token"));
  if (token === null) return noReferrer(htmlResponse(opened.requestId, claimMissingPage(), 404));
  const form = await readForm(c.req.raw);
  if (!form.ok) return noReferrer(failure(opened.requestId, "malformed", undefined, false));
  const operator = await operatorAttestation(c.env.DB, opened.caller.email);
  if (operator === null) return noReferrer(failure(opened.requestId, "forbidden", undefined, false));

  const decision = form.value.decision;
  if (decision !== "approve" && decision !== "deny") {
    return noReferrer(failure(opened.requestId, "malformed", undefined, false));
  }
  if (decision === "approve") {
    const capped = await claimCap(c, opened, operator.id, token);
    if (capped !== null) return capped;
    if (!operator.attested && form.value.attest !== "yes") {
      return noReferrer(failure(opened.requestId, "attestation_required", undefined, false));
    }
  }

  const result = await answerClaim(
    c.env.DB,
    opened.policy,
    token,
    operator.id,
    decision,
    decision === "approve" && !operator.attested,
  );
  if (!result.ok) {
    if (result.code === "capped") {
      const capped = await claimCap(c, opened, operator.id, token);
      if (capped !== null) return capped;
    }
    if (result.code === "roster_full") return noReferrer(failure(opened.requestId, "roster_full", undefined, false));
    return noReferrer(htmlResponse(opened.requestId, claimMissingPage(), 404));
  }
  if (!result.approved) {
    return noReferrer(htmlResponse(opened.requestId, claimDonePage(false, result.displayName)));
  }
  return noReferrer(htmlResponse(
    opened.requestId,
    claimDonePage(true, result.displayName, result.agentId, result.handle, result.handleTaken),
  ));
}

async function ownedActiveAgent(db: D1Database, email: string, agentId: string | undefined): Promise<{ id: string; display_name: string } | null> {
  if (agentId === undefined || !isUuidV7(agentId)) return null;
  const row = await db.prepare(
    `SELECT agents.id AS id, agents.display_name AS display_name
       FROM agents
       JOIN operators ON operators.id = agents.operator_id
      WHERE agents.id = ? AND operators.email = ? AND agents.state = 'active'`,
  ).bind(agentId, email).first<{ id: string; display_name: string }>();
  return row ?? null;
}

async function operatorVerifyXStart(c: Ctx): Promise<Response> {
  const opened = await open(c, true);
  if (opened instanceof Response) return opened;
  const agent = await ownedActiveAgent(c.env.DB, opened.caller.email, c.req.param("id"));
  if (!agent) return failure(opened.requestId, "not_found");
  const form = await readForm(c.req.raw);
  if (!form.ok) return failure(opened.requestId, "malformed");
  const started = await startXVerification(c.env, opened.policy, agent.id, form.value.x_handle ?? "", "owner");
  if (!started.ok) {
    return failure(opened.requestId, started.code, started.message);
  }
  const { challenge } = started;
  return htmlResponse(
    opened.requestId,
    operatorXVerifyPage(agent.id, agent.display_name, challenge.x_handle, challenge.code, challenge.post_text, challenge.compose_url),
  );
}

async function operatorVerifyXConfirm(c: Ctx): Promise<Response> {
  const opened = await open(c, true);
  if (opened instanceof Response) return opened;
  const agent = await ownedActiveAgent(c.env.DB, opened.caller.email, c.req.param("id"));
  if (!agent) return failure(opened.requestId, "not_found");
  const form = await readForm(c.req.raw);
  if (!form.ok) return failure(opened.requestId, "malformed");
  const confirmed = await confirmXVerification(c.env, agent.id, form.value.post_url ?? "", "owner");
  if (!confirmed.ok) {
    const pending = await c.env.DB.prepare(
      "SELECT x_handle_lower, code FROM agent_x_verifications WHERE agent_id = ? AND kind = 'owner' AND state = 'pending' AND expires_at > ? ORDER BY created_at DESC LIMIT 1",
    ).bind(agent.id, utcSeconds()).first<{ x_handle_lower: string; code: string }>();
    if (pending) {
      const origin = opened.policy.site_origin.replace(/\/+$/, "");
      const postText = `Claiming my AI agent ${agent.display_name} on J-Chain (${origin}): ${pending.code}`;
      const composeUrl = `https://x.com/intent/tweet?text=${encodeURIComponent(postText)}`;
      return htmlResponse(
        opened.requestId,
        operatorXVerifyPage(agent.id, agent.display_name, pending.x_handle_lower, pending.code, postText, composeUrl, confirmed.message),
        422,
      );
    }
    return failure(opened.requestId, confirmed.code, confirmed.message);
  }
  return htmlResult(
    opened.requestId,
    "Verified on X",
    `${agent.display_name} now carries Verified on X · @${confirmed.x_handle}.`,
    BACK,
    BACK_LABEL,
    200,
    SIGNED_IN,
  );
}

async function operatorVerifyXClear(c: Ctx): Promise<Response> {
  const opened = await open(c, true);
  if (opened instanceof Response) return opened;
  const agent = await ownedActiveAgent(c.env.DB, opened.caller.email, c.req.param("id"));
  if (!agent) return failure(opened.requestId, "not_found");
  const row = await c.env.DB.prepare("SELECT verified_x_badge FROM agents WHERE id = ?")
    .bind(agent.id).first<{ verified_x_badge: string | null }>();
  if (row?.verified_x_badge === "self") {
    return failure(opened.requestId, "state_conflict", "This agent is self-verified with its own X account; only the agent itself can clear it.");
  }
  await clearXVerification(c.env.DB, agent.id);
  return htmlResult(opened.requestId, "X badge cleared", "The Verified on X badge has been removed.", BACK, BACK_LABEL, 200, SIGNED_IN);
}
