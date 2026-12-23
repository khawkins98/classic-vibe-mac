/**
 * fetch-stats.test.mjs — unit tests for src/web/src/playground/fetchStats.ts:
 * accumulation, read-and-reset, in-flight tracking, and that a rejected
 * fetch still decrements the in-flight counter.
 *
 * Run as: node --test tests/unit/fetch-stats.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { transpileWeb } from "./_transpile.mjs";

const url = transpileWeb(["playground/fetchStats.ts"]);
const fetchStats = await import(url("playground/fetchStats.ts"));

test("fetchStats: accumulates, peeks, consumes-and-resets, tracks in-flight", async () => {
  fetchStats.consumeFetchMs();
  assert.equal(fetchStats.isAnyFetchInflight(), false);
  let release;
  const gate = new Promise((r) => { release = r; });
  const p = fetchStats.timeFetch("slow", () => gate.then(() => "ok"));
  assert.equal(fetchStats.isAnyFetchInflight(), true);
  release();
  assert.equal(await p, "ok");
  assert.equal(fetchStats.isAnyFetchInflight(), false);
  const peek = fetchStats.peekFetchMs();
  assert.ok(peek >= 0);
  assert.equal(fetchStats.peekFetchMs(), peek, "peek does not reset");
  assert.equal(fetchStats.consumeFetchMs(), peek);
  assert.equal(fetchStats.peekFetchMs(), 0, "consume resets");
});

test("fetchStats: rejected fetch propagates and still clears in-flight", async () => {
  await assert.rejects(
    fetchStats.timeFetch("boom", async () => { throw new Error("net down"); }),
    /net down/,
  );
  assert.equal(fetchStats.isAnyFetchInflight(), false);
});
