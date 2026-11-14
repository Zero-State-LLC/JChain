// The request body readers every route shares. A JSON body needs an application/json content
// type and must be one object. An HTML form body needs application/x-www-form-urlencoded, and a
// repeated field is malformed. Anything else is { ok: false }, which routes answer as malformed.

export type FormResult = { ok: true; value: Record<string, string> } | { ok: false };
export type JsonResult = { ok: true; value: Record<string, unknown> } | { ok: false };

function hasType(request: Request, prefix: string): boolean {
  const type = request.headers.get("content-type");
  return type !== null && type.toLowerCase().startsWith(prefix);
}

// URL-encoded HTML form bodies. A repeated field is malformed.
export async function readForm(request: Request): Promise<FormResult> {
  if (!hasType(request, "application/x-www-form-urlencoded")) return { ok: false };
  const bytes = await readBoundedBody(request);
  if (bytes === null) return { ok: false };
  const text = new TextDecoder().decode(bytes);
  const params = new URLSearchParams(text);
  const value: Record<string, string> = {};
  for (const [key, item] of params.entries()) {
    if (Object.hasOwn(value, key)) return { ok: false };
    value[key] = item;
  }
  return { ok: true, value };
}

export async function readJsonObject(request: Request): Promise<JsonResult> {
  if (!hasType(request, "application/json")) return { ok: false };
  let parsed: unknown;
  try {
    const bytes = await readBoundedBody(request);
    if (bytes === null) return { ok: false };
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { ok: false };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false };
  return { ok: true, value: parsed as Record<string, unknown> };
}

// For a route that takes the same fields from a page form or from JSON. `form` says which,
// for routes that answer a form with a page and JSON with JSON.
export async function readFormOrJson(
  request: Request,
): Promise<{ ok: true; value: Record<string, unknown>; form: boolean } | { ok: false }> {
  if (hasType(request, "application/json")) {
    const body = await readJsonObject(request);
    return body.ok ? { ...body, form: false } : body;
  }
  if (hasType(request, "application/x-www-form-urlencoded")) {
    const body = await readForm(request);
    return body.ok ? { ...body, form: true } : body;
  }
  return { ok: false };
}


// Bound actual streamed bytes, including requests without Content-Length.
export async function readBoundedBody(request: Request, maxBytes = 64 * 1024): Promise<Uint8Array | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    await request.body?.cancel().catch(() => undefined);
    return null;
  }
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void reader.cancel().catch(() => undefined); }, 15000);
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (timedOut) return null;
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel(); return null; }
      chunks.push(value);
    }
    const out = new Uint8Array(size); let at = 0;
    for (const chunk of chunks) { out.set(chunk, at); at += chunk.byteLength; }
    return out;
  } catch { await reader.cancel().catch(() => undefined); return null; }
  finally { clearTimeout(timer); reader.releaseLock(); }
}
