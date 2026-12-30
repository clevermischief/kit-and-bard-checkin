import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker, {
  handleRequest,
  expire,
  INSTALL_TTL_SECONDS,
  isoWeekKey,
  MAX_BODY_BYTES,
} from "../src/worker.ts";

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0001_counts.sql", import.meta.url), "utf8"));
  const binding = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      let args = [];
      return {
        bind(...values) {
          args = values;
          return this;
        },
        run() {
          return stmt.run(...args);
        },
        all() {
          return { results: stmt.all(...args) };
        },
      };
    },
    batch(statements) {
      db.exec("BEGIN");
      try {
        for (const statement of statements) statement.run();
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return {
    db,
    CHECKIN_DB: binding,
    ADMISSION: { limit: async () => ({ success: true }) },
    CHECKIN_ADMIN_TOKEN: "top-secret-admin",
  };
}
async function stats(env) {
  const res = await handleRequest(
    new Request("https://example.test/v1/stats", {
      headers: { Authorization: "Bearer " + env.CHECKIN_ADMIN_TOKEN },
    }),
    env,
    NOW,
  );
  assert.equal(res.status, 200);
  return res.json();
}

const VALID_ID = "550e8400-e29b-41d4-a716-446655440000";
const NOW = new Date("2026-12-22T18:00:00Z");

describe("checkin.kitandbard.com worker", () => {
  it("accepts a valid check-in, stores 8-week TTL, and drops IP and User-Agent headers", async () => {
    const env = setup();
    const req = new Request("https://checkin.kitandbard.com/v1/checkin", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "203.0.113.42",
        "User-Agent": "SensitiveAgent/9.9",
      },
      body: JSON.stringify({
        install_id: VALID_ID,
        version: "0.1.0",
        modules: { players: "0.1.0", studio: "0.1.0" },
        arch: "arm64",
        origin_mode: "https",
      }),
    });

    const res = await handleRequest(req, env, NOW);
    assert.equal(res.status, 204);
    const row = env.db.prepare("SELECT * FROM installs WHERE id=?").get(VALID_ID);
    assert.equal(row.expires, NOW.getTime() + INSTALL_TTL_SECONDS * 1000);

    // Prove zero IP or User-Agent leaked into database rows
    for (const val of [
      JSON.stringify(row),
      JSON.stringify(env.db.prepare("SELECT * FROM totals").all()),
    ]) {
      assert.equal(val.includes("203.0.113.42"), false);
      assert.equal(val.includes("SensitiveAgent"), false);
    }

    assert.equal((await stats(env)).weeks[0].week, isoWeekKey(NOW));
    const agg = (await stats(env)).weeks[0];
    assert.equal(agg.active, 1);
    assert.equal(agg.versions["0.1.0"], 1);
    assert.equal(agg.module_sets["players+studio"], 1);
    assert.equal(agg.arches["arm64"], 1);
    assert.equal(agg.origin_modes["https"], 1);
  });

  it("deduplicates repeated check-ins within the same week and updates version cleanly", async () => {
    const env = setup();
    const send = (version) =>
      handleRequest(
        new Request("https://checkin.kitandbard.com/v1/checkin", {
          method: "POST",
          body: JSON.stringify({
            install_id: VALID_ID,
            version,
            modules: { players: version },
            arch: "amd64",
            origin_mode: "loopback",
          }),
        }),
        env,
        NOW,
      );

    assert.equal((await send("0.1.0")).status, 204);
    assert.equal((await send("0.1.1")).status, 204);

    const agg = (await stats(env)).weeks[0];
    assert.equal(agg.active, 1);
    assert.equal(agg.versions["0.1.0"], undefined);
    assert.equal(agg.versions["0.1.1"], 1);
  });

  it("rejects malformed payloads, extra fields, non-v4 UUIDs, and oversized bodies", async () => {
    const env = setup();

    const badCases = [
      JSON.stringify({
        install_id: "not-a-uuid",
        version: "0.1.0",
        modules: { players: "0.1.0" },
        arch: "arm64",
        origin_mode: "https",
      }),
      JSON.stringify({
        install_id: VALID_ID,
        version: "0.1.0",
        modules: { players: "0.1.0" },
        arch: "arm64",
        origin_mode: "https",
        extra_pii: "nope",
      }),
      JSON.stringify({
        install_id: VALID_ID,
        version: "0.1.0",
        modules: { unknown: "0.1.0" },
        arch: "arm64",
        origin_mode: "https",
      }),
      JSON.stringify({
        install_id: VALID_ID,
        version: "0.1.0",
        modules: { players: "0.1.0" },
        arch: "arm64",
        origin_mode: "public_url",
      }),
      "x".repeat(MAX_BODY_BYTES + 1),
    ];

    for (const body of badCases) {
      const res = await handleRequest(
        new Request("https://checkin.kitandbard.com/v1/checkin", { method: "POST", body }),
        env,
        NOW,
      );
      assert.equal(res.status, 400);
    }
    assert.equal(env.db.prepare("SELECT count(*) n FROM installs").get().n, 0);
  });

  it("removes install_id and increments opted_out on DELETE, and gates /v1/stats behind Bearer auth", async () => {
    const env = setup();

    await handleRequest(
      new Request("https://checkin.kitandbard.com/v1/checkin", {
        method: "POST",
        body: JSON.stringify({
          install_id: VALID_ID,
          version: "0.1.0",
          modules: { studio: "0.1.0" },
          arch: "arm64",
          origin_mode: "lan_http",
        }),
      }),
      env,
      NOW,
    );

    const delRes = await handleRequest(
      new Request(`https://checkin.kitandbard.com/v1/checkin/${VALID_ID}`, { method: "DELETE" }),
      env,
      NOW,
    );
    assert.equal(delRes.status, 204);
    assert.equal(env.db.prepare("SELECT count(*) n FROM installs").get().n, 0);

    // Unauthorized stats request must fail with 401
    const unauth = await handleRequest(
      new Request("https://checkin.kitandbard.com/v1/stats"),
      env,
      NOW,
    );
    assert.equal(unauth.status, 401);

    // Authorized stats request returns active count (0) and weekly opted_out (1)
    const authRes = await handleRequest(
      new Request("https://checkin.kitandbard.com/v1/stats", {
        headers: { Authorization: "Bearer top-secret-admin" },
      }),
      env,
      NOW,
    );
    assert.equal(authRes.status, 200);
    const stats = await authRes.json();
    assert.equal(stats.active_installs, 0);
    assert.equal(stats.weeks[0].opted_out, 1);
  });
});

it("counts simultaneous installs, preserves past totals and expires identifiers", async () => {
  const env = setup();
  const send = (id, now = NOW) =>
    handleRequest(
      new Request("https://example.test/v1/checkin", {
        method: "POST",
        body: JSON.stringify({
          install_id: id,
          version: "0.1.0",
          modules: { studio: "0.1.0" },
          arch: "amd64",
          origin_mode: "https",
        }),
      }),
      env,
      now,
    );
  const both = await Promise.all([send(VALID_ID), send(VALID_ID.slice(0, -1) + "1")]);
  assert.deepEqual(
    both.map((r) => r.status),
    [204, 204],
  );
  assert.equal((await stats(env)).weeks[0].active, 2);
  await send(VALID_ID, new Date(NOW.getTime() + 7 * 86400000));
  assert.deepEqual(
    (await stats(env)).weeks.map((w) => w.active),
    [2, 1],
  );
  await expire(env, new Date(NOW.getTime() + INSTALL_TTL_SECONDS * 1000));
  assert.equal(env.db.prepare("SELECT count(*) n FROM installs").get().n, 1);
  env.ADMISSION.limit = async () => ({ success: false });
  assert.equal((await send(VALID_ID)).status, 429);
});

it("stops an oversized stream without waiting for the rest", async () => {
  let canceled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(2049));
    },
    cancel() {
      canceled = true;
    },
  });
  const req = new Request("https://example.test/v1/checkin", {
    method: "POST",
    duplex: "half",
    body: stream,
  });
  assert.equal((await handleRequest(req, setup(), NOW)).status, 400);
  assert.ok(canceled);
});

it("fails closed if storage is unbound or the withdrawal transaction fails", async () => {
  const env = setup();
  const req = () => new Request("https://example.test/healthz");
  assert.equal((await worker.fetch(req(), {})).status, 503);
  assert.equal((await worker.fetch(req(), env)).status, 200);
  const send = new Request("https://example.test/v1/checkin", {
    method: "POST",
    body: JSON.stringify({
      install_id: VALID_ID,
      version: "0.1.0",
      modules: { studio: "0.1.0" },
      arch: "amd64",
      origin_mode: "https",
    }),
  });
  assert.equal((await worker.fetch(send, env)).status, 204);
  env.db.exec(
    "CREATE TRIGGER broken_delete BEFORE DELETE ON installs BEGIN SELECT RAISE(ABORT, 'fixture'); END;",
  );
  const removed = await worker.fetch(
    new Request("https://example.test/v1/checkin/" + VALID_ID, { method: "DELETE" }),
    env,
  );
  assert.equal(removed.status, 503);
  assert.equal(env.db.prepare("SELECT count(*) n FROM withdrawals").get().n, 0);
  assert.equal(env.db.prepare("SELECT count(*) n FROM installs").get().n, 1);
});
