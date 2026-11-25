import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MAX_CONCURRENT_SUBAGENTS,
  LaunchScheduler,
  resolveMaxConcurrentSubagents,
} from "../pi-extension/subagents/concurrency.ts";

const tick = () => new Promise((r) => setImmediate(r));

describe("subagent concurrency cap", () => {
  it("defaults to 10 and accepts only positive integers", () => {
    assert.equal(DEFAULT_MAX_CONCURRENT_SUBAGENTS, 10);
    assert.equal(resolveMaxConcurrentSubagents(undefined), 10);
    assert.equal(resolveMaxConcurrentSubagents(""), 10);
    assert.equal(resolveMaxConcurrentSubagents(" 4 "), 4);
    assert.equal(resolveMaxConcurrentSubagents("1"), 1);
    for (const bad of ["0", "-3", "2.5", "ten", "1e3"]) {
      assert.equal(resolveMaxConcurrentSubagents(bad), 10, bad);
    }
  });

  it("hands out slots up to the cap, then refuses", () => {
    const s = new LaunchScheduler(() => 2);
    const a = s.tryAcquire();
    const b = s.tryAcquire();
    assert.ok(a && b);
    assert.equal(s.tryAcquire(), null);
    assert.equal(s.activeCount, 2);
    a!();
    assert.equal(s.activeCount, 1);
    assert.ok(s.tryAcquire());
  });

  it("starts queued launches in FIFO order as slots free, one per release", async () => {
    const s = new LaunchScheduler(() => 1);
    const first = s.tryAcquire()!;
    const started: string[] = [];
    const releases: Record<string, () => void> = {};
    for (const name of ["q1", "q2", "q3"]) {
      const pos = s.enqueue({
        name,
        kind: "spawn",
        queuedAt: 0,
        start: (release) => {
          started.push(name);
          releases[name] = release;
        },
      });
      assert.equal(pos, s.queuedCount, "position is 1-based in arrival order");
    }
    assert.deepEqual([s.positionOf("q1"), s.positionOf("q3"), s.positionOf("nope")], [1, 3, 0]);

    first();
    await tick();
    assert.deepEqual(started, ["q1"]);
    assert.equal(s.queuedCount, 2);

    releases.q1();
    releases.q1(); // idempotent: must not free a second slot
    await tick();
    assert.deepEqual(started, ["q1", "q2"]);
    assert.equal(s.activeCount, 1);
  });

  it("never lets a new launch jump the queue", () => {
    const s = new LaunchScheduler(() => 1);
    s.tryAcquire();
    s.enqueue({ name: "waiting", kind: "spawn", queuedAt: 0, start: () => {} });
    // Even if a slot were free, a waiting launch goes first.
    assert.equal(s.tryAcquire(), null);
  });

  it("frees the slot when a queued launch throws", async () => {
    const s = new LaunchScheduler(() => 1);
    const first = s.tryAcquire()!;
    s.enqueue({ name: "boom", kind: "spawn", queuedAt: 0, start: () => { throw new Error("launch failed"); } });
    s.enqueue({ name: "next", kind: "spawn", queuedAt: 0, start: () => {} });
    first();
    await tick();
    await tick();
    assert.equal(s.queuedCount, 0, "the failed launch freed its slot for the next one");
    assert.equal(s.activeCount, 1);
  });

  it("cancels queued launches and reports changes", () => {
    let changes = 0;
    const s = new LaunchScheduler(() => 1, () => changes++);
    s.tryAcquire();
    s.enqueue({ name: "a", kind: "spawn", queuedAt: 0, start: () => assert.fail("must not start") });
    s.enqueue({ name: "b", kind: "resume", queuedAt: 0, start: () => assert.fail("must not start") });
    const dropped = s.cancelAll();
    assert.deepEqual(dropped.map((j) => j.name), ["a", "b"]);
    assert.equal(s.queuedCount, 0);
    assert.ok(changes >= 3);
  });
});
