// SyncEngine.create({ seed }): a new database starts from a file built by the
// backend instead of a paged pull, then syncs from where that file stops.
import { describe, expect, it as itBase, vi } from "vitest";
import { BrowserPlatform, type BrowserPlatformOptions } from "./platform/browser";
import type { Platform } from "./platform/platform";
import { SyncEngine } from "./sync_engine";
import type { Migration, Seed } from "./config";
import type { Syncer } from "./syncer";
import { PagedServer } from "./test_support/paged_server";
import { exec, fillSeedSchema, readPages, rows } from "./test_support/seed";

const uid = () => crypto.randomUUID();

const it = itBase
  .extend("track", ({}, { onCleanup }) => {
    const opened = new Set<{ close(): unknown }>();
    onCleanup(async () => {
      for (const o of opened) await o.close();
    });
    return <T extends { close(): unknown }>(o: T) => (opened.add(o), o);
  })
  .extend(
    "open",
    ({ track }) =>
      async (dbName: string, o: Partial<BrowserPlatformOptions> = {}) => {
        const p = new BrowserPlatform({ dbName, namespace: uid(), ...o });
        await p.start();
        return track(p);
      },
  );

type Open = (dbName: string, o?: Partial<BrowserPlatformOptions>) => Promise<BrowserPlatform>;

const SCHEMA = `
  CREATE TABLE invoices(id INTEGER PRIMARY KEY, label TEXT, amount INTEGER);
  CREATE TABLE entries(id INTEGER PRIMARY KEY, invoice_id INTEGER, amount INTEGER);`;
const v1: Migration = { version: 1, run: (db) => db.exec(SCHEMA) };
const v2: Migration = { version: 2, run: (db) => db.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY, text TEXT)") };

/** 10 invoices then 20 entries: versions 1 to 30 */
function server() {
  const s = new PagedServer(["invoices", "entries"], {});
  for (let id = 1; id <= 10; id++) s.upsert("invoices", { id, label: `invoice ${id}`, amount: id * 100 });
  for (let id = 1; id <= 20; id++) s.upsert("entries", { id, invoice_id: (id % 10) + 1, amount: id });
  return s;
}

const syncerOf = (s: PagedServer): Syncer => ({
  pull: vi.fn(async (request) => s.pull(request)),
  push: vi.fn(async (request) => s.push(request)),
});

/**
 * What the backend would build: a file of the client's schema (`userVersion`),
 * holding `tables` as the server has them, and nothing of sync-sqlite's own.
 * Built in an attached empty file, encrypted when `reserved` (its plain pages
 * then keep the cipher's reserved bytes).
 */
async function seedFile(
  open: Open,
  s: PagedServer,
  { tables = ["invoices", "entries"], userVersion = 1, reserved = false } = {},
) {
  const source = await open(`source-${uid()}`, reserved ? { encryptionKey: "source-key" } : {});
  await exec(source, "ATTACH 'built.db' AS built");
  for (const statement of SCHEMA.split(";").filter((x) => x.trim())) {
    await exec(source, statement.replace("CREATE TABLE ", "CREATE TABLE built."));
  }
  for (const table of tables) {
    for (const row of s.rows(table)) {
      const cols = Object.keys(row);
      await exec(source, `INSERT INTO built.${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, Object.values(row));
    }
  }
  await exec(source, `PRAGMA built.user_version = ${userVersion}`);
  const file = await readPages(source, "built");
  await source.close();
  return file;
}

/** The bytes of `file` from `from`, in chunks of `chunk` */
async function* chunks(file: Uint8Array, from: number, chunk = 4096) {
  for (let i = from; i < file.length; i += chunk) yield file.slice(i, i + chunk);
}

const count = async (engine: SyncEngine<any, any>, table: string) =>
  (await engine.sql<number>({ sql: `SELECT count(*) FROM ${table}` })).rows[0];

describe("SyncEngine.create({ seed })", () => {
  it("starts a new database from the seed, then pulls what changed since its version", async ({ open, track }) => {
    const s = server();
    const file = await seedFile(open, s);
    const seeded = `v${s.version}`;
    s.upsert("invoices", { id: 11, label: "after the seed", amount: 1 });

    const syncer = syncerOf(s);
    const engine = track(
      await SyncEngine.create(await open(`db-${uid()}`), {
        syncer,
        mutators: {},
        migrations: [v1],
        autoSync: false,
        seed: () => ({ after: { version: seeded }, bytes: (from) => chunks(file, from) }),
      }),
    );
    expect(await count(engine, "invoices")).toBe(10);
    expect(await count(engine, "entries")).toBe(20);
    expect(syncer.pull).not.toHaveBeenCalled();

    await engine.sync();
    expect(s.pulls[0].version).toBe(seeded);
    expect(await count(engine, "invoices")).toBe(11);
  });

  it("a seed with a cursor: the paged pull goes on from it", async ({ open, track }) => {
    const s = server();
    const file = await seedFile(open, s, { tables: ["invoices"] });
    const cursor = JSON.stringify({ v0: s.version, pos: { invoices: null, entries: 0 }, done: 10 });

    const engine = track(
      await SyncEngine.create(await open(`db-${uid()}`), {
        syncer: syncerOf(s),
        mutators: {},
        migrations: [v1],
        autoSync: false,
        pullLimit: 5,
        seed: () => ({ after: { cursor }, bytes: (from) => chunks(file, from) }),
      }),
    );
    expect((await engine.syncState()).isBootstrapping).toBe(true);
    expect(await count(engine, "invoices")).toBe(10);
    expect(await count(engine, "entries")).toBe(0);

    await engine.sync();
    expect(s.pulls[0].cursor).toBe(cursor);
    expect(await count(engine, "entries")).toBe(20);
  });

  it("does not seed, nor ask for a seed, a database that has synced", async ({ open, track }) => {
    const s = server();
    const dbName = `db-${uid()}`;
    const first = await SyncEngine.create(await open(dbName, { namespace: dbName }), {
      syncer: syncerOf(s),
      mutators: {},
      migrations: [v1],
      autoSync: false,
    });
    await first.sync();
    first.close();

    const seed = vi.fn((): Seed => ({ after: { version: "v1" }, bytes: () => chunks(new Uint8Array(0), 0) }));
    const again = track(
      await SyncEngine.create(await open(dbName, { namespace: dbName }), {
        syncer: syncerOf(s),
        mutators: {},
        migrations: [v1],
        autoSync: false,
        seed,
      }),
    );
    expect(seed).not.toHaveBeenCalled();
    expect(await count(again, "entries")).toBe(20);
  });

  it("streams the seed from a ReadableStream of small chunks", async ({ open, track }) => {
    const s = server();
    const file = await seedFile(open, s);
    const stream = (from: number) =>
      new ReadableStream<Uint8Array>({
        async start(controller) {
          for await (const chunk of chunks(file, from, 1000)) controller.enqueue(chunk);
          controller.close();
        },
      });
    const engine = track(
      await SyncEngine.create(await open(`db-${uid()}`), {
        syncer: syncerOf(s),
        mutators: {},
        migrations: [v1],
        autoSync: false,
        seed: () => ({ after: { version: `v${s.version}` }, bytes: stream }),
      }),
    );
    expect(await count(engine, "entries")).toBe(20);
  });

  describe("interrupted", () => {
    /** A seed file larger than the engine's chunks (16 MB): some of it is committed before a failure */
    async function bigSeedFile(open: Open) {
      const source = await open(`source-${uid()}`);
      await exec(source, "ATTACH 'built.db' AS built");
      await fillSeedSchema(source, 12_000, 1500, "built");
      await exec(source, "PRAGMA built.user_version = 1");
      const file = await readPages(source, "built");
      await source.close();
      return file;
    }
    const bigV1: Migration = { version: 1, run: async () => {} };
    /** Yields `file` from `from`, failing after `failAt` bytes of it */
    async function* failing(file: Uint8Array, from: number, failAt: number) {
      for await (const chunk of chunks(file, from, 1 << 20)) {
        if (from + chunk.length > failAt) throw new Error("network gone");
        from += chunk.length;
        yield chunk;
      }
    }

    it("resumes, at the next create, where the last committed bytes left off", async ({ open, track }) => {
      const file = await bigSeedFile(open);
      expect(file.length).toBeGreaterThan(20 << 20);
      const dbName = `db-${uid()}`;
      const after = { version: "v1" };
      const noServer: Syncer = { pull: vi.fn(), push: vi.fn() };

      await expect(
        SyncEngine.create(await open(dbName, { namespace: dbName }), {
          syncer: noServer,
          mutators: {},
          migrations: [bigV1],
          autoSync: false,
          seed: () => ({ after, bytes: (from) => failing(file, from, file.length - 1000) }),
        }),
      ).rejects.toThrow(/network gone/);

      const froms: number[] = [];
      const engine = track(
        await SyncEngine.create(await open(dbName, { namespace: dbName }), {
          syncer: noServer,
          mutators: {},
          migrations: [bigV1],
          autoSync: false,
          seed: () => ({ after, bytes: (from) => (froms.push(from), chunks(file, from)) }),
        }),
      );
      expect(froms).toHaveLength(1);
      expect(froms[0]).toBeGreaterThanOrEqual(16 << 20);
      expect(await count(engine, "invoices")).toBe(12_000);
    });

    it("refuses to open, without the seed, a database whose seed was interrupted", async ({ open, track }) => {
      const file = await bigSeedFile(open);
      const dbName = `db-${uid()}`;
      const after = { version: "v1" };
      const noServer: Syncer = { pull: vi.fn(), push: vi.fn() };
      const migration = { version: 1, run: vi.fn(async () => {}) };

      await expect(
        SyncEngine.create(await open(dbName, { namespace: dbName }), {
          syncer: noServer,
          mutators: {},
          migrations: [bigV1],
          autoSync: false,
          seed: () => ({ after, bytes: (from) => failing(file, from, file.length - 1000) }),
        }),
      ).rejects.toThrow(/network gone/);

      // half written: no migration may run on it
      await expect(
        SyncEngine.create(await open(dbName, { namespace: dbName }), {
          syncer: noServer,
          mutators: {},
          migrations: [migration],
          autoSync: false,
        }),
      ).rejects.toThrow(/seed was interrupted/);
      expect(migration.run).not.toHaveBeenCalled();

      // with the seed, it finishes
      const engine = track(
        await SyncEngine.create(await open(dbName, { namespace: dbName }), {
          syncer: noServer,
          mutators: {},
          migrations: [bigV1],
          autoSync: false,
          seed: () => ({ after, bytes: (from) => chunks(file, from) }),
        }),
      );
      expect(await count(engine, "invoices")).toBe(12_000);
    });

    it("starts over when the file to seed is another one", async ({ open, track }) => {
      const big = await bigSeedFile(open);
      const s = server();
      const small = await seedFile(open, s);
      const dbName = `db-${uid()}`;
      const noServer: Syncer = { pull: vi.fn(), push: vi.fn() };

      await expect(
        SyncEngine.create(await open(dbName, { namespace: dbName }), {
          syncer: noServer,
          mutators: {},
          migrations: [bigV1],
          autoSync: false,
          seed: () => ({ after: { version: "big" }, bytes: (from) => failing(big, from, big.length - 1000) }),
        }),
      ).rejects.toThrow(/network gone/);

      const froms: number[] = [];
      const engine = track(
        await SyncEngine.create(await open(dbName, { namespace: dbName }), {
          syncer: noServer,
          mutators: {},
          migrations: [v1],
          autoSync: false,
          seed: () => ({ after: { version: "small" }, bytes: (from) => (froms.push(from), chunks(small, from)) }),
        }),
      );
      expect(froms).toEqual([0]);
      expect(await count(engine, "entries")).toBe(20);
    });
  });

  it("runs the migrations the seed file does not have", async ({ open, track }) => {
    const s = server();
    const file = await seedFile(open, s, { userVersion: 1 });
    const engine = track(
      await SyncEngine.create(await open(`db-${uid()}`), {
        syncer: syncerOf(s),
        mutators: {},
        migrations: [v1, v2],
        autoSync: false,
        seed: () => ({ after: { version: `v${s.version}` }, bytes: (from) => chunks(file, from) }),
      }),
    );
    expect((await engine.sql<number>({ sql: "SELECT * FROM pragma_user_version" })).rows).toEqual([2]);
    expect(await count(engine, "notes")).toBe(0);
    expect(await count(engine, "invoices")).toBe(10);
  });

  it("refuses a seed file of a schema newer than the client's migrations", async ({ open }) => {
    const s = server();
    const file = await seedFile(open, s, { userVersion: 2 });
    await expect(
      SyncEngine.create(await open(`db-${uid()}`), {
        syncer: syncerOf(s),
        mutators: {},
        migrations: [v1],
        autoSync: false,
        seed: () => ({ after: { version: `v${s.version}` }, bytes: (from) => chunks(file, from) }),
      }),
    ).rejects.toThrow(/schema version 2 is newer than this client's \(1\)/);
  });

  it("two tabs at once: one seeds, the other finds the database seeded", async ({ open, track }) => {
    const s = server();
    const file = await seedFile(open, s);
    const dbName = `db-${uid()}`;
    const bytes = vi.fn((from: number) => chunks(file, from));
    const config = () => ({
      syncer: syncerOf(s),
      mutators: {},
      migrations: [v1],
      autoSync: false,
      seed: () => ({ after: { version: `v${s.version}` }, bytes }),
    });
    const [a, b] = await Promise.all([
      open(dbName, { namespace: dbName }).then((p) => SyncEngine.create(p, config())),
      open(dbName, { namespace: dbName }).then((p) => SyncEngine.create(p, config())),
    ]);
    track(a);
    track(b);
    expect(bytes).toHaveBeenCalledTimes(1);
    expect(await count(a, "entries")).toBe(20);
    expect(await count(b, "entries")).toBe(20);
  });

  it("seeds an encrypted database", async ({ open, track }) => {
    const s = server();
    const file = await seedFile(open, s, { reserved: true });
    const p: Platform = await open(`db-${uid()}`, { encryptionKey: "k1" });
    const engine = track(
      await SyncEngine.create(p, {
        syncer: syncerOf(s),
        mutators: {},
        migrations: [v1],
        autoSync: false,
        seed: () => ({ after: { version: `v${s.version}` }, bytes: (from) => chunks(file, from) }),
      }),
    );
    expect(await count(engine, "entries")).toBe(20);
    expect(await rows(p, "SELECT count(*) FROM config WHERE key = 'version'")).toEqual([1]);
  });
});
