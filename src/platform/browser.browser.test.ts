import { describe, expect, it as itBase, vi } from "vitest";
import { BrowserPlatform, type BrowserPlatformOptions } from "./browser";
import { DatabaseLockedError, PlatformClosedError, SyncEngine, defineMutators, type PullResponse } from "../index";
import type { Platform } from "./platform";

const uid = () => crypto.randomUUID();
const worker = () => {
  const w = new Worker(new URL("../worker.js", import.meta.url), {
    type: "module",
  });
  return w;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const sql = (
  p: Platform,
  s: string,
  params: unknown[] = [],
  isReadonly = true,
) => p.call("query", { sql: s, params, isReadonly });

/** The platforms of a test, closed (and awaited) at its end. */
const it = itBase.extend("open", ({}, { onCleanup }) => {
  const opened: Platform[] = [];
  onCleanup(async () => {
    await Promise.all(opened.map((p) => p.close()));
  });
  return async (ns: string, o: Partial<BrowserPlatformOptions> = {}) => {
    const platform = new BrowserPlatform({
      dbName: ":memory:",
      namespace: ns,
      worker,
      ...o,
    });
    await platform.start();
    opened.push(platform);
    return platform;
  };
});

describe("call", () => {
  it("call worker and get response", async ({ open }) => {
    expect((await sql(await open(uid()), "SELECT 1")).rows).toEqual([1]);
  });

  it("invalid syntax", async ({ open }) => {
    await expect(sql(await open(uid()), "SELEC 1")).rejects.toThrow(
      /syntax error/i,
    );
  });

  it("export: get database export", async ({ open }) => {
    const p = await open(uid());
    await sql(p, "CREATE TABLE t (x)", [], false);
    const data = await p.call("export", undefined);
    expect(new TextDecoder().decode(data.slice(0, 15))).toBe("SQLite format 3");
  });
});

describe("blobs", () => {
  it("cross the worker and the channel between tabs as Uint8Array", async ({ open }) => {
    const ns = uid();
    const leader = await open(ns);
    const follower = await open(ns);
    const data = new Uint8Array([0, 1, 254, 255]);
    await sql(leader, "CREATE TABLE f (id INTEGER PRIMARY KEY, data BLOB)", [], false);
    await sql(follower, "INSERT INTO f VALUES (1, ?)", [data], false);

    for (const tab of [leader, follower]) {
      const { rows } = await sql(tab, "SELECT data, typeof(data) AS t FROM f");
      expect(rows).toEqual([{ data, t: "blob" }]);
      expect((rows[0] as { data: unknown }).data).toBeInstanceOf(Uint8Array);
    }
  });
});

describe("leader", () => {
  it("2 platforms : 1 leader, 1 DB", async ({ open }) => {
    const ns = uid();
    const a = await open(ns);
    const b = await open(ns);
    await sql(a, "CREATE TABLE t (x)", [], false);
    await sql(a, "INSERT INTO t VALUES (1)", [], false);
    expect((await sql(b, "SELECT x FROM t")).rows).toEqual([1]);

    const { held } = await navigator.locks.query();
    expect(held?.filter((l) => l.name === `${ns}:leader`)).toHaveLength(1);
  });

  it("new tab don't break inflights request of other tab", async ({ open }) => {
    const ns = uid();
    const a = await open(ns);
    const inflight = sql(
      a,
      "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 300000) SELECT COUNT(*) FROM c",
    );
    await open(ns);
    await expect(inflight).resolves.toBeDefined();
  });

  it("failover: leader leave place for another one", async ({ open }) => {
    const ns = uid();
    const a = await open(ns);
    const b = await open(ns);
    a.close();

    await vi.waitFor(
      async () => expect((await sql(b, "SELECT 1")).rows).toEqual([1]),
      { timeout: 1_000, interval: 100 },
    );
  });

  it("OPFS data stay after leader close", async ({ open }) => {
    const ns = uid();
    const dbName = `${ns}.db`;
    const a = await open(ns, { dbName });
    await sql(a, "CREATE TABLE t (x)", [], false);
    await sql(a, "INSERT INTO t VALUES (?)", [42], false);
    a.close();

    const b = await open(ns, { dbName });
    expect((await sql(b, "SELECT x FROM t")).rows).toEqual([42]);
  });
});

describe("several databases", () => {
  // 2 tabs on 2 dbs: 2 leaders, 2 workers, 2 SAH pools opened at the same time
  it("2 tabs open 2 different OPFS dbs at the same time", async ({ open }) => {
    const a = await open(uid(), { dbName: `${uid()}.db` });
    const b = await open(uid(), {
      dbName: `${uid()}.db`,
      encryptionKey: "k",
    });

    await sql(a, "CREATE TABLE t (x)", [], false);
    await sql(a, "INSERT INTO t VALUES ('a')", [], false);
    await sql(b, "CREATE TABLE t (x)", [], false);
    await sql(b, "INSERT INTO t VALUES ('b')", [], false);

    expect((await sql(a, "SELECT x FROM t")).rows).toEqual(["a"]);
    expect((await sql(b, "SELECT x FROM t")).rows).toEqual(["b"]);
  });

  it("closing a db keeps the other one open, and it can be reopened", async ({
    open,
  }) => {
    const dbA = `${uid()}.db`;
    const a = await open(uid(), { dbName: dbA });
    const b = await open(uid(), { dbName: `${uid()}.db` });
    await sql(a, "CREATE TABLE t (x)", [], false);
    await sql(a, "INSERT INTO t VALUES (1)", [], false);
    await a.close();

    expect((await sql(b, "SELECT 1")).rows).toEqual([1]);
    const again = await open(uid(), { dbName: dbA });
    expect((await sql(again, "SELECT x FROM t")).rows).toEqual([1]);
    expect((await sql(b, "SELECT 1")).rows).toEqual([1]);
  });

  it("each db is stored in its own OPFS directory", async ({ open }) => {
    const dbName = `${uid()}.db`;
    await open(uid(), { dbName });

    const root = await navigator.storage.getDirectory();
    const pools = await root.getDirectoryHandle("sync-sqlite");
    await expect(pools.getDirectoryHandle(dbName)).resolves.toBeDefined();
  });

  it("rejects a db name with '/'", async ({ open }) => {
    await expect(open(uid(), { dbName: `${uid()}/x.db` })).rejects.toThrow(
      /invalid database name/,
    );
  });
});

describe("lock", () => {
  it("exclusion between platform and order", async ({ open }) => {
    const ns = uid();
    const a = await open(ns);
    const b = await open(ns);
    const order: string[] = [];
    await Promise.all([
      a.lock(async () => {
        order.push("a:start");
        await sleep(50);
        order.push("a:end");
      }),
      b.lock(async () => {
        order.push("b");
      }),
    ]);
    expect(order).toEqual(["a:start", "a:end", "b"]);
  });

  it("error drop lock", async ({ open }) => {
    const p = await open(uid());
    await expect(
      p.lock(async () => {
        throw new Error("x");
      }),
    ).rejects.toThrow("x");
    await expect(p.lock(async () => "ok")).resolves.toBe("ok");
  });
});

describe("notifications", () => {
  it("delivered to others not to sender", async ({ open }) => {
    const ns = uid();
    const a = await open(ns);
    const b = await open(ns);
    const onA = vi.fn(),
      onB = vi.fn();
    a.onTablesChanged(onA);
    b.onTablesChanged(onB);
    a.notifyTablesChanged(["jobs"]);
    a.notifyTablesChanged("*");
    await vi.waitFor(() => expect(onB.mock.calls).toEqual([[["jobs"]], ["*"]]));
    await sleep(50);
    expect(onA).not.toHaveBeenCalled();
  });

  it("isolated by namespace", async ({ open }) => {
    const a = await open(uid());
    const other = await open(uid());
    const onOther = vi.fn();
    other.onTablesChanged(onOther);
    a.notifyTablesChanged(["jobs"]);
    await sleep(50);
    expect(onOther).not.toHaveBeenCalled();
  });

  it("unsubscribe", async ({ open }) => {
    const ns = uid();
    const a = await open(ns);
    const b = await open(ns);
    const onB = vi.fn();
    b.onTablesChanged(onB)();
    a.notifyTablesChanged(["jobs"]);
    await sleep(50);
    expect(onB).not.toHaveBeenCalled();
  });
});

describe("open and close", () => {
  it("tab1 close, tab2 get leader, tab3 inflights request are replayed", async ({
    open,
  }) => {
    const ns = uid();
    const a = await open(ns);
    const b = await open(ns);
    const c = await open(ns);

    const inflight = sql(
      c,
      "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 300000) SELECT COUNT(*) FROM c",
    );
    a.close();

    await expect(inflight).resolves.toBeDefined();
  });

  it("follower close does not close the leader database", async ({ open }) => {
    const ns = uid();
    const leader = await open(ns);
    const follower = await open(ns);
    await follower.close();

    expect((await sql(leader, "SELECT 1")).rows).toEqual([1]);
  });

  it("close is idempotent and later calls are rejected", async ({ open }) => {
    const p = await open(uid());
    await p.close();
    await expect(p.close()).resolves.toBeUndefined();
    await expect(sql(p, "SELECT 1")).rejects.toThrow(/closed/);
  });
});

/**
 * A worker holding the OPFS files of a database, as the worker of a page
 * being unloaded still does for a moment. `release()` lets go of them.
 */
async function holdFiles(dbName: string) {
  const code = `
    let handles = [];
    onmessage = async ({ data }) => {
      if (data.hold) {
        const root = await navigator.storage.getDirectory();
        const pool = await (await root.getDirectoryHandle("sync-sqlite")).getDirectoryHandle(data.hold);
        const files = await pool.getDirectoryHandle(".opaque");
        for await (const file of files.values()) handles.push(await file.createSyncAccessHandle());
      } else {
        handles.forEach((h) => h.close());
      }
      postMessage("done");
    };`;
  const holder = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
  const send = (message: object) =>
    new Promise((done) => {
      holder.onmessage = done;
      holder.postMessage(message);
    });
  await send({ hold: dbName });
  return {
    release: async () => {
      await send({ release: true });
      holder.terminate();
    },
  };
}

describe("known errors", () => {
  it("start rejects with a DatabaseLockedError while another context holds the files, and can be retried", async ({
    open,
  }) => {
    const ns = uid();
    const dbName = `${ns}.db`;
    await (await open(ns, { dbName })).close();
    const holder = await holdFiles(dbName);

    const locked = new BrowserPlatform({ dbName, namespace: ns, worker });
    await expect(locked.start()).rejects.toBeInstanceOf(DatabaseLockedError);
    await locked.close();

    await holder.release();
    const retried = await open(ns, { dbName });
    expect((await sql(retried, "SELECT 1")).rows).toEqual([1]);
  });

  it("a sync interrupted by close rejects with a PlatformClosedError, without logging it", async ({
    open,
  }) => {
    const platform = await open(uid());
    let answer: ((response: PullResponse) => void) | undefined;
    const engine = await SyncEngine.create(platform, {
      mutators: defineMutators({}),
      autoSync: false,
      syncer: { push: async () => {}, pull: () => new Promise((resolve) => (answer = resolve)) },
    });
    const logged = vi.spyOn(console, "error");

    const syncing = engine.sync();
    await vi.waitFor(() => expect(answer).toBeDefined());
    await platform.close();
    answer!({ type: "changes", version: "v1", last_mutation_id: 0, mutations: [] });

    await expect(syncing).rejects.toBeInstanceOf(PlatformClosedError);
    expect(logged).not.toHaveBeenCalled();
  });
});
