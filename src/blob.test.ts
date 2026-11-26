import { describe, test as baseTest, vi } from "vitest";
import { sql, SyncEngine } from "./sync_engine";
import { Syncer } from "./syncer";
import { PullResponse, PushRequest } from "./sync_sqlite/sync_sqlite";
import { DBHandle, defineMutators } from "./config";
import { Platform } from "./platform/platform";
import { createTestHub } from "./testing";
import { decodeJson, encodeJson } from "./blob";

const it = baseTest.extend("hub", async () => {
  return createTestHub();
});

const bytes = (...b: number[]) => new Uint8Array(b);

const mutators = defineMutators({
  putFile: async (
    db: DBHandle,
    file: { id: number; data: Uint8Array; meta: { thumb: Uint8Array } },
  ) => {
    await db.sql(
      sql`INSERT INTO files (id, data, thumb) VALUES (${file.id}, ${file.data}, ${file.meta.thumb})
          ON CONFLICT (id) DO UPDATE SET data = excluded.data, thumb = excluded.thumb`,
    );
  },
  appendByte: async (db: DBHandle, id: number) => {
    await db.sql(
      sql`UPDATE files SET data = unhex(hex(data) || '2A') WHERE id = ${id}`,
    );
  },
});

function buildEngine(platform: Platform, syncer: Syncer) {
  return SyncEngine.create(platform, {
    syncer,
    mutators,
    autoSync: false,
    migrations: [
      {
        version: 1,
        run: (db) =>
          db.exec(
            "CREATE TABLE files (id INTEGER PRIMARY KEY, data BLOB, thumb BLOB, note TEXT)",
          ),
      },
    ],
  });
}

const noSync: Syncer = {
  push: async () => {},
  pull: async () => {
    throw Error("no sync used");
  },
};

const changes = (
  version: string,
  records: Record<string, unknown>[],
  last_mutation_id = 0,
): PullResponse => ({
  type: "changes",
  version,
  last_mutation_id,
  mutations: [{ op: "upsert", table: "files", pks: ["id"], records }],
});

describe("blobs", () => {
  it("writes and reads a Uint8Array", async ({ expect, hub }) => {
    const engine = await buildEngine(hub.newTab(), noSync);
    const data = bytes(0, 1, 127, 128, 255);
    await engine.mutate.putFile({ id: 1, data, meta: { thumb: bytes() } });

    const { rows } = await engine.sql(
      sql`SELECT data, thumb, typeof(data) AS t, typeof(thumb) AS tt FROM files`,
    );
    expect(rows).toEqual([{ data, thumb: bytes(), t: "blob", tt: "blob" }]);

    // a single column gives the value itself
    const { rows: single } = await engine.sql(sql`SELECT data FROM files`);
    expect(single[0]).toBeInstanceOf(Uint8Array);
    expect(single).toEqual([data]);

    // a blob as a parameter of a read
    const { rows: found } = await engine.sql(
      sql`SELECT id FROM files WHERE data = ${data}`,
    );
    expect(found).toEqual([1]);
  });

  it("accepts an ArrayBuffer as a parameter", async ({ expect, hub }) => {
    const engine = await buildEngine(hub.newTab(), noSync);
    await engine.mutate.putFile({ id: 1, data: bytes(9, 8), meta: { thumb: bytes(1) } });
    const { rows } = await engine.sql(
      sql`SELECT count(*) FROM files WHERE data = ${bytes(9, 8).buffer}`,
    );
    expect(rows).toEqual([1]);
  });

  it("pushes a payload holding blobs as Uint8Array", async ({ expect, hub }) => {
    const push = vi.fn<Syncer["push"]>();
    const pull = vi.fn<Syncer["pull"]>().mockResolvedValue(changes("v1", []));
    const engine = await buildEngine(hub.newTab(), { push, pull });
    const file = { id: 1, data: bytes(0, 255), meta: { thumb: bytes(7) } };
    await engine.mutate.putFile(file);
    await engine.sync();

    const request = push.mock.calls[0][0] as PushRequest;
    expect(request.mutations).toEqual([
      { id: 1, name: "putFile", args: file },
    ]);
    const args = request.mutations[0].args as typeof file;
    expect(args.data).toBeInstanceOf(Uint8Array);
    expect(args.meta.thumb).toBeInstanceOf(Uint8Array);
  });

  it("replays a mutator with its blobs after a pull", async ({ expect, hub }) => {
    const syncer: Syncer = {
      push: vi.fn(),
      pull: vi
        .fn<Syncer["pull"]>()
        .mockResolvedValue(changes("v1", [{ id: 2, data: null }])),
    };
    const engine = await buildEngine(hub.newTab(), syncer);
    const data = bytes(1, 2, 3);
    await engine.mutate.putFile({ id: 1, data, meta: { thumb: bytes(4) } });
    await engine.sync(); // revert, apply, replay the unacknowledged mutation

    const { rows } = await engine.sql(
      sql`SELECT id, data, thumb FROM files ORDER BY id`,
    );
    expect(rows).toEqual([
      { id: 1, data, thumb: bytes(4) },
      { id: 2, data: null, thumb: null },
    ]);
  });

  it("pulls blobs as Uint8Array, objects as JSON text", async ({ expect, hub }) => {
    const syncer: Syncer = {
      push: vi.fn(),
      pull: vi.fn<Syncer["pull"]>().mockResolvedValue(
        changes("v1", [
          { id: 1, data: bytes(0, 255), thumb: bytes(0, 255), note: null },
          // the engine knows no tag: the JSON form of a blob is decoded by the Syncer
          { id: 2, data: null, thumb: null, note: { $blob: "AA==" } },
          { id: 3, data: bytes(), thumb: null, note: [1, 2] },
        ]),
      ),
    };
    const engine = await buildEngine(hub.newTab(), syncer);
    await engine.sync();

    const { rows } = await engine.sql(
      sql`SELECT id, data, thumb, note, typeof(thumb) AS t FROM files ORDER BY id`,
    );
    expect(rows).toEqual([
      { id: 1, data: bytes(0, 255), thumb: bytes(0, 255), note: null, t: "blob" },
      { id: 2, data: null, thumb: null, note: '{"$blob":"AA=="}', t: "null" },
      { id: 3, data: bytes(), thumb: null, note: "[1,2]", t: "null" },
    ]);
  });

  it("pulls blobs from a JSON response with decodeJson", async ({ expect, hub }) => {
    // what a server sends: base64 broken into lines, as PostgreSQL's encode() does
    const body = JSON.stringify(changes("v1", [{ id: 1, data: { $blob: "AP\n8=" } }]));
    const syncer: Syncer = {
      push: vi.fn(),
      pull: vi.fn<Syncer["pull"]>().mockImplementation(async () => decodeJson(body)),
    };
    const engine = await buildEngine(hub.newTab(), syncer);
    await engine.sync();

    const { rows } = await engine.sql(sql`SELECT data FROM files WHERE id = 1`);
    expect(rows).toEqual([bytes(0, 255)]);
  });

  it("reverts and replays a blob change on a new server base", async ({
    expect,
    hub,
  }) => {
    const syncer: Syncer = {
      push: vi.fn(),
      pull: vi
        .fn<Syncer["pull"]>()
        .mockResolvedValueOnce(changes("v1", [{ id: 1, data: bytes(1) }]))
        .mockResolvedValueOnce(changes("v2", [{ id: 1, data: bytes(2) }]))
        // acknowledges the mutation, with the row it wrote on the server
        .mockResolvedValueOnce(changes("v3", [{ id: 1, data: bytes(2, 0x2a) }], 1)),
    };
    const engine = await buildEngine(hub.newTab(), syncer);
    await engine.sync();
    await engine.mutate.appendByte(1); // 01 2a
    await engine.sync(); // revert -> 01, server -> 02, replay -> 02 2a

    const read = () => engine.sql(sql`SELECT data FROM files WHERE id = 1`);
    expect((await read()).rows).toEqual([bytes(2, 0x2a)]);

    await engine.sync(); // acknowledged: nothing left to replay
    expect((await read()).rows).toEqual([bytes(2, 0x2a)]);
  });
});

describe("NULL", () => {
  it("is read as null, not undefined", async ({ expect, hub }) => {
    const engine = await buildEngine(hub.newTab(), noSync);
    const { rows } = await engine.sql(sql`SELECT NULL AS a, 1 AS b`);
    expect(rows[0]).toStrictEqual({ a: null, b: 1 });
    expect((await engine.sql(sql`SELECT NULL`)).rows).toStrictEqual([null]);
  });

  it("stays null in a pushed and replayed payload", async ({ expect, hub }) => {
    const push = vi.fn<Syncer["push"]>();
    const replayed: unknown[] = [];
    const engine = await SyncEngine.create(hub.newTab(), {
      syncer: {
        push,
        pull: vi.fn<Syncer["pull"]>().mockResolvedValue(changes("v1", [])),
      },
      mutators: defineMutators({
        note: async (_db: DBHandle, p: { text: string | null }) => {
          replayed.push(p);
        },
      }),
      autoSync: false,
      migrations: [
        {
          version: 1,
          run: (db) => db.exec("CREATE TABLE files (id INTEGER PRIMARY KEY)"),
        },
      ],
    });
    await engine.mutate.note({ text: null });
    await engine.sync();

    expect(push.mock.calls[0][0].mutations[0].args).toStrictEqual({ text: null });
    // the first run, then the replay after the pull
    expect(replayed).toStrictEqual([{ text: null }, { text: null }]);
  });
});

describe("encodeJson / decodeJson", () => {
  baseTest("round-trips blobs nested anywhere", ({ expect }) => {
    const value = {
      a: bytes(0, 1, 255),
      list: [bytes(), { b: bytes(42) }],
      text: "x",
    };
    const json = encodeJson(value);
    expect(JSON.parse(json)).toEqual({
      a: { $blob: "AAH/" },
      list: [{ $blob: "" }, { b: { $blob: "Kg==" } }],
      text: "x",
    });
    expect(decodeJson(json)).toEqual(value);
  });

  baseTest("handles a large blob", ({ expect }) => {
    const big = new Uint8Array(200_000).map((_, i) => i % 256);
    expect(decodeJson(encodeJson(big))).toEqual(big);
  });
});
