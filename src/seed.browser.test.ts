// Seed: a database file streamed in order (seedBegin, seedAppend, seedFinish)
// and written as the pages of a new client database, plain or encrypted on the way.
import { describe, expect, it as itBase } from "vitest";
import { BrowserPlatform, type BrowserPlatformOptions } from "./platform/browser";
import type { Platform } from "./platform/platform";
import {
  CHACHA20_RESERVED,
  SECRET,
  appendSeed,
  exec,
  fillSeedSchema,
  pageSizeOf,
  readPages,
  reservedBytes,
  rows,
  seed,
} from "./test_support/seed";

const uid = () => crypto.randomUUID();
const SQLITE_HEADER = "SQLite format 3";
/** Small chunks, not page aligned: a page is split over two appends */
const CHUNK = 10_000;
const INVOICES = 3000;

const it = itBase
  .extend("track", ({}, { onCleanup }) => {
    const opened = new Set<Platform>();
    onCleanup(async () => {
      await Promise.all([...opened].map((p) => p.close()));
    });
    return <P extends Platform>(p: P) => (opened.add(p), p);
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

/**
 * A seed file built with the lib: plain pages, with the cipher's reserved bytes
 * when `reserved` (read from an encrypted database: what the backend must build).
 */
async function buildSeed(open: Open, { reserved, pageSize }: { reserved: boolean; pageSize?: number }) {
  const source = await open(`source-${uid()}`, reserved ? { encryptionKey: "source-key" } : {});
  if (!pageSize) {
    await fillSeedSchema(source, INVOICES);
  } else {
    // an empty attached file takes a page size (VACUUM does not change an encrypted one's)
    await exec(source, "ATTACH 'built.db' AS built");
    await exec(source, `PRAGMA built.page_size = ${pageSize}`);
    await fillSeedSchema(source, INVOICES, 0, "built");
  }
  const file = await readPages(source, pageSize ? "built" : "main");
  await source.close();
  return file;
}

/** What a seeded database must answer: the seed's data, and sync-sqlite's own tables */
async function expectSeeded(p: Platform) {
  expect(await rows(p, "PRAGMA integrity_check")).toEqual(["ok"]);
  expect(await rows(p, "SELECT count(*) FROM invoices")).toEqual([INVOICES]);
  expect(await rows(p, "SELECT v FROM secrets")).toEqual([SECRET]);
  const [hits] = await rows<number>(p, "SELECT count(*) FROM invoices_fts WHERE invoices_fts MATCH 'ordinateur'");
  expect(hits).toBeGreaterThan(0);
  expect(await rows(p, "SELECT count(*) FROM pending_mutations")).toEqual([0]);
  const [clientId] = await rows<string>(p, "SELECT value FROM config WHERE key = 'client_id'");
  expect(clientId).toMatch(/^[0-9a-f-]{36}$/);
}

/** Raw bytes of the OPFS slot holding `name` (sahpool: 4096-byte header, file name on 512) */
async function rawSlot(dbName: string, name: string): Promise<Uint8Array> {
  const root = await navigator.storage.getDirectory();
  const opaque = await (await (await root.getDirectoryHandle("sync-sqlite")).getDirectoryHandle(dbName)).getDirectoryHandle(".opaque");
  // a closed worker may still hold the sync access handles for a moment
  for (let attempt = 0; ; attempt++) {
    try {
      for await (const handle of opaque.values()) {
        if (!(handle instanceof FileSystemFileHandle)) continue;
        const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
        const head = bytes.subarray(0, 512);
        if (new TextDecoder().decode(head.subarray(0, head.indexOf(0))).endsWith(name)) return bytes.subarray(4096);
      }
      throw new Error(`no slot for ${name}`);
    } catch (e) {
      if (attempt >= 20) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

describe("seed", () => {
  it("builds seed files with or without the cipher's reserved bytes", async ({ open }) => {
    expect(reservedBytes(await buildSeed(open, { reserved: false }))).toBe(0);
    const file = await buildSeed(open, { reserved: true });
    expect(reservedBytes(file)).toBe(CHACHA20_RESERVED);
    expect(new TextDecoder().decode(file.subarray(0, 15))).toBe(SQLITE_HEADER);
  });

  it("streams a seed into the database itself, in chunks that split pages", async ({ open }) => {
    const file = await buildSeed(open, { reserved: false });
    const p = await open(`seed-${uid()}`);
    expect(await p.call("seedBegin", { id: "seed" })).toBe(0);
    await appendSeed(p, file, { chunk: CHUNK });
    await p.call("seedFinish", {});
    await expectSeeded(p);
  });

  it("takes the whole file in one append", async ({ open }) => {
    const file = await buildSeed(open, { reserved: false });
    const p = await open(`seed-${uid()}`);
    await seed(p, file, { chunk: file.length });
    await expectSeeded(p);
  });

  it("takes the seed's page size (the database's is 8192)", async ({ open }) => {
    const file = await buildSeed(open, { reserved: true, pageSize: 4096 });
    expect(pageSizeOf(file)).toBe(4096);
    const p = await open(`seed-${uid()}`, { encryptionKey: "k1" });
    await seed(p, file, { chunk: CHUNK });
    await expectSeeded(p);
    expect(await rows(p, "PRAGMA page_size")).toEqual([4096]);
  });

  it("gives the seeded database a client id of its own, not the seed file's", async ({ open }) => {
    // a seed file read from a database of the lib: it holds that database's config
    const source = await open(`source-${uid()}`);
    await fillSeedSchema(source, INVOICES);
    const [sourceId] = await rows<string>(source, "SELECT value FROM config WHERE key = 'client_id'");
    const file = await readPages(source);
    await source.close();

    const p = await open(`seed-${uid()}`);
    const [before] = await rows<string>(p, "SELECT value FROM config WHERE key = 'client_id'");
    await seed(p, file, { chunk: CHUNK });
    const [after] = await rows<string>(p, "SELECT value FROM config WHERE key = 'client_id'");
    expect(after).not.toBe(before);
    expect(after).not.toBe(sourceId);
  });

  it("the seeded database opens again as is", async ({ open }) => {
    const file = await buildSeed(open, { reserved: false });
    const dbName = `seed-${uid()}`;
    const p = await open(dbName, { namespace: dbName });
    await seed(p, file, { chunk: CHUNK });
    await p.close();
    const again = await open(dbName, { namespace: dbName });
    await expectSeeded(again);
  });

  it("encrypts the seed with the database's key as it is written", async ({ open }) => {
    const file = await buildSeed(open, { reserved: true });
    const dbName = `seed-${uid()}`;
    const p = await open(dbName, { encryptionKey: "k1" });
    await seed(p, file, { chunk: CHUNK });
    await expectSeeded(p);
    await p.close();

    const raw = await rawSlot(dbName, dbName);
    expect(raw.length).toBeGreaterThanOrEqual(file.length);
    const text = new TextDecoder("latin1").decode(raw);
    expect(text.startsWith(SQLITE_HEADER)).toBe(false);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("ordinateur");
  });

  it("refuses, from its first bytes, to encrypt a seed without reserved bytes", async ({ open }) => {
    const file = await buildSeed(open, { reserved: false });
    const p = await open(`seed-${uid()}`, { encryptionKey: "k1" });
    await p.call("seedBegin", { id: "seed" });
    await expect(p.call("seedAppend", file.subarray(0, CHUNK))).rejects.toThrow(/reserves 0 bytes per page, 32 needed/);
  });

  it("refuses to seed a database that is not new", async ({ open }) => {
    const synced = await open(`seed-${uid()}`);
    await exec(synced, "INSERT INTO config (key, value) VALUES ('version', 'v1')");
    await expect(synced.call("seedBegin", { id: "seed" })).rejects.toThrow(/not new/);

    const pending = await open(`seed-${uid()}`);
    await exec(pending, "INSERT INTO pending_mutations (name, args, changeset) VALUES ('m', NULL, x'00')");
    await expect(pending.call("seedBegin", { id: "seed" })).rejects.toThrow(/not new/);
  });

  it("resumes after the worker is gone mid-seed, the database half written", async ({ open }) => {
    const file = await buildSeed(open, { reserved: true });
    const dbName = `seed-${uid()}`;
    const size = pageSizeOf(file);
    const half = Math.floor(file.length / 2) + 123; // mid-page

    const first = await open(dbName, { encryptionKey: "k1", namespace: dbName });
    expect(await first.call("seedBegin", { id: "seed" })).toBe(0);
    await appendSeed(first, file, { to: half, chunk: CHUNK });
    await first.close(); // what was committed stays, the partial page is lost

    // the database is half overwritten: it must still open, and resume
    const again = await open(dbName, { encryptionKey: "k1", namespace: dbName });
    const from = await again.call("seedBegin", { id: "seed" });
    expect(from % size).toBe(0);
    expect(from).toBeGreaterThan(0);
    expect(from).toBeLessThanOrEqual(half);
    await appendSeed(again, file, { from, chunk: CHUNK });
    await again.call("seedFinish", {});
    await expectSeeded(again);
  });

  it("refuses to finish a seed that is not complete", async ({ open }) => {
    const file = await buildSeed(open, { reserved: false });
    const p = await open(`seed-${uid()}`);
    await p.call("seedBegin", { id: "seed" });
    await appendSeed(p, file, { to: file.length - pageSizeOf(file), chunk: CHUNK });
    await expect(p.call("seedFinish", {})).rejects.toThrow(/incomplete/);
  });

  it("refuses an append or a finish without a seed begun", async ({ open }) => {
    const p = await open(`seed-${uid()}`);
    await expect(p.call("seedAppend", new Uint8Array(10))).rejects.toThrow(/no seed in progress/);
    await expect(p.call("seedFinish", {})).rejects.toThrow(/no seed in progress/);
  });

  it("refuses an empty chunk (a detached buffer arrives empty)", async ({ open }) => {
    const p = await open(`seed-${uid()}`);
    await p.call("seedBegin", { id: "seed" });
    await expect(p.call("seedAppend", new Uint8Array(0))).rejects.toThrow(/no bytes/);
  });

  describe("chunk buffers", () => {
    /** A transferred buffer is detached: emptied on this side */
    const detached = (buffer: ArrayBufferLike) => buffer.byteLength === 0;

    it("the leader transfers a chunk's buffer to its worker: no copy", async ({ open }) => {
      const file = await buildSeed(open, { reserved: false });
      const p = await open(`seed-${uid()}`);
      await p.call("seedBegin", { id: "seed" });
      const chunk = file.slice();
      await p.call("seedAppend", chunk);
      expect(detached(chunk.buffer)).toBe(true);
      await p.call("seedFinish", {});
      await expectSeeded(p);
    });

    it("copies a view of a larger buffer instead of detaching that buffer", async ({ open }) => {
      const file = await buildSeed(open, { reserved: false });
      const p = await open(`seed-${uid()}`);
      await seed(p, file, { chunk: CHUNK });
      expect(detached(file.buffer)).toBe(false);
      await expectSeeded(p);
    });

    it("another tab's chunk goes through the leader, its buffer kept", async ({ open }) => {
      const file = await buildSeed(open, { reserved: false });
      const dbName = `seed-${uid()}`;
      const leader = await open(dbName, { namespace: dbName });
      const other = await open(dbName, { namespace: dbName });
      await other.call("seedBegin", { id: "seed" });
      const chunk = file.slice();
      await other.call("seedAppend", chunk);
      expect(detached(chunk.buffer)).toBe(false);
      await other.call("seedFinish", {});
      await expectSeeded(leader);
    });
  });
});
