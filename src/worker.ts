// Browser-independent, opt-in weekly install reporting. Only identifier-free
// counts persist past the eight-week active window. Never log request metadata.
export const MAX_BODY_BYTES = 2048;
export const INSTALL_TTL_SECONDS = 56 * 24 * 60 * 60; // 4,838,400 s (8 weeks)

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]{1,32})?$/;
const ARCH_RE = /^[a-z0-9_-]{1,24}$/;
const ORIGIN_MODES = new Set(["loopback", "lan_http", "https"]);
const ALLOWED_MODULES = new Set(["players", "studio"]);
const ALLOWED_KEYS = new Set(["install_id", "version", "modules", "arch", "origin_mode"]);

interface Statement {
  bind(...args: (string | number)[]): Statement;
  run(): Promise<unknown>;
  all<T>(): Promise<{ results: T[] }>;
}
export interface Env {
  CHECKIN_DB: { prepare(sql: string): Statement; batch(statements: Statement[]): Promise<unknown> };
  ADMISSION: { limit(input: { key: string }): Promise<{ success: boolean }> };
  CHECKIN_ADMIN_TOKEN?: string;
}

export interface CheckinPayload {
  install_id: string;
  version: string;
  modules: Partial<Record<"players" | "studio", string>>;
  arch: string;
  origin_mode: "loopback" | "lan_http" | "https";
}

export interface StoredInstall {
  version: string;
  modules: Partial<Record<"players" | "studio", string>>;
  arch: string;
  origin_mode: "loopback" | "lan_http" | "https";
}

export interface WeekAggregate {
  week: string;
  active: number;
  opted_out: number;
  versions: Record<string, number>;
  module_sets: Record<string, number>;
  module_versions: Record<string, number>;
  arches: Record<string, number>;
  origin_modes: Record<string, number>;
}

export function isoWeekKey(date = new Date()): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

export function validatePayload(raw: unknown): CheckinPayload | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) return null;
  }
  const installId = obj["install_id"];
  const version = obj["version"];
  const arch = obj["arch"];
  const originMode = obj["origin_mode"];
  const rawModules = obj["modules"];
  if (typeof installId !== "string" || !UUID_V4_RE.test(installId)) return null;
  if (typeof version !== "string" || version.length > 64 || !VERSION_RE.test(version)) return null;
  if (typeof arch !== "string" || !ARCH_RE.test(arch)) return null;
  if (typeof originMode !== "string" || !ORIGIN_MODES.has(originMode)) return null;
  if (typeof rawModules !== "object" || rawModules === null || Array.isArray(rawModules)) {
    return null;
  }
  const modEntries = Object.entries(rawModules as Record<string, unknown>);
  if (modEntries.length === 0) return null;
  const modules: Partial<Record<"players" | "studio", string>> = {};
  for (const [mod, ver] of modEntries) {
    if (
      !ALLOWED_MODULES.has(mod) ||
      typeof ver !== "string" ||
      ver.length > 64 ||
      !VERSION_RE.test(ver)
    )
      return null;
    modules[mod as "players" | "studio"] = ver;
  }
  return {
    install_id: installId.toLowerCase(),
    version,
    modules,
    arch,
    origin_mode: originMode as CheckinPayload["origin_mode"],
  };
}

function emptyWeek(week: string): WeekAggregate {
  return {
    week,
    active: 0,
    opted_out: 0,
    versions: {},
    module_sets: {},
    module_versions: {},
    arches: {},
    origin_modes: {},
  };
}

function adjustCount(map: Record<string, number>, key: string, delta: number): void {
  const next = (Object.hasOwn(map, key) ? map[key] : 0) + delta;
  if (next <= 0) delete map[key];
  else Object.defineProperty(map, key, { value: next, configurable: true, enumerable: true });
}

function moduleSetKey(modules: StoredInstall["modules"]): string {
  return Object.keys(modules).sort().join("+");
}

function applyInstallDelta(agg: WeekAggregate, rec: StoredInstall, delta: number): void {
  agg.active = Math.max(0, agg.active + delta);
  adjustCount(agg.versions, rec.version, delta);
  adjustCount(agg.module_sets, moduleSetKey(rec.modules), delta);
  for (const [mod, ver] of Object.entries(rec.modules)) {
    if (ver) adjustCount(agg.module_versions, `${mod}@${ver}`, delta);
  }
  adjustCount(agg.arches, rec.arch, delta);
  adjustCount(agg.origin_modes, rec.origin_mode, delta);
}

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function boundedBody(request: Request): Promise<Uint8Array> {
  const out = new Uint8Array(MAX_BODY_BYTES);
  const reader = request.body?.getReader();
  if (!reader) return out.subarray(0, 0);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return out.subarray(0, length);
      if (length + value.length > out.length) {
        await reader.cancel();
        return out.subarray(0, 0);
      }
      out.set(value, length);
      length += value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

async function handlePostCheckin(request: Request, env: Env, now: Date): Promise<Response> {
  const rawBytes = await boundedBody(request);
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_BODY_BYTES) {
    return json({ error: "invalid_payload" }, 400);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const payload = validatePayload(parsed);
  if (!payload) return json({ error: "invalid_payload" }, 400);

  const week = isoWeekKey(now);
  const { install_id, ...fields } = payload;
  const dimensions = JSON.stringify({
    ...fields,
    modules: Object.fromEntries(Object.entries(fields.modules).sort()),
  });
  await env.CHECKIN_DB.prepare(
    "INSERT INTO installs (id,week,dimensions,expires) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET week=excluded.week,dimensions=excluded.dimensions,expires=excluded.expires",
  )
    .bind(install_id, week, dimensions, now.getTime() + INSTALL_TTL_SECONDS * 1000)
    .run();
  return accepted();
}

function accepted() {
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}

async function handleDeleteCheckin(installId: string, env: Env, now: Date) {
  if (!UUID_V4_RE.test(installId)) return json({ error: "invalid_id" }, 400);
  const id = installId.toLowerCase(),
    db = env.CHECKIN_DB;
  await db.batch([
    db
      .prepare(
        "INSERT INTO withdrawals SELECT ?,1 WHERE EXISTS(SELECT 1 FROM installs WHERE id=? AND expires>?) ON CONFLICT(week) DO UPDATE SET n=n+1",
      )
      .bind(isoWeekKey(now), id, now.getTime()),
    db.prepare("DELETE FROM installs WHERE id=?").bind(id),
  ]);
  return accepted();
}

async function handleGetStats(request: Request, env: Env, now: Date): Promise<Response> {
  const token = env.CHECKIN_ADMIN_TOKEN ?? "";
  const auth = request.headers.get("Authorization") ?? "";
  const prefix = "Bearer ";
  if (!token || !auth.startsWith(prefix) || !timingSafeEqual(auth.slice(prefix.length), token)) {
    return json({ error: "unauthorized" }, 401);
  }
  const db = env.CHECKIN_DB;
  const { results: active } = await db
    .prepare("SELECT count(*) AS n FROM installs WHERE expires>?")
    .bind(now.getTime())
    .all<{ n: number }>();
  const weeks = new Map<string, WeekAggregate>();
  const rows = await db
    .prepare("SELECT week, dimensions, n FROM totals")
    .all<{ week: string; dimensions: string; n: number }>();
  for (const row of rows.results) {
    const agg = weeks.get(row.week) ?? emptyWeek(row.week);
    applyInstallDelta(agg, JSON.parse(row.dimensions) as StoredInstall, row.n);
    weeks.set(row.week, agg);
  }
  for (const row of (
    await db.prepare("SELECT week,n FROM withdrawals").all<{ week: string; n: number }>()
  ).results) {
    const agg = weeks.get(row.week) ?? emptyWeek(row.week);
    agg.opted_out = row.n;
    weeks.set(row.week, agg);
  }
  return json({
    active_installs: active[0].n,
    weeks: [...weeks.values()].sort((a, b) => a.week.localeCompare(b.week)),
  });
}

export async function expire(env: Env, now = new Date()) {
  await env.CHECKIN_DB.prepare("DELETE FROM installs WHERE expires<=?").bind(now.getTime()).run();
}

export async function handleRequest(
  request: Request,
  env: Env,
  now = new Date(),
): Promise<Response> {
  const url = new URL(request.url);
  // Reserve separate capacity for deletion. Never key limits by a visitor identifier.
  if (url.pathname.startsWith("/v1/")) {
    const key =
      request.method === "DELETE" ? "withdraw" : request.method === "POST" ? "report" : "read";
    if (!(await env.ADMISSION.limit({ key })).success) return json({ error: "rate_limited" }, 429);
  }
  if (url.pathname === "/v1/checkin" && request.method === "POST") {
    return handlePostCheckin(request, env, now);
  }
  const delMatch = /^\/v1\/checkin\/([^/]+)$/.exec(url.pathname);
  if (delMatch && request.method === "DELETE") {
    return handleDeleteCheckin(delMatch[1], env, now);
  }
  if (url.pathname === "/v1/stats" && request.method === "GET") {
    return handleGetStats(request, env, now);
  }
  if (url.pathname === "/healthz" && request.method === "GET") {
    if (!env.CHECKIN_DB || !env.ADMISSION) return json({ error: "unavailable" }, 503);
    return json({ ok: true });
  }
  return json({ error: "not_found" }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handleRequest(request, env);
    } catch {
      return json({ error: "unavailable" }, 503);
    }
  },
  async scheduled(_event: unknown, env: Env) {
    await expire(env);
  },
};
