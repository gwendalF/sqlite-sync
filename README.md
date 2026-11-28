# sync-sqlite

Local-first SQLite for the browser, kept in sync with your server.

> The latest documentation is on [GitHub](https://github.com/gwendalF/sqlite-sync#readme): the
> README shipped with the package is the one of its version.

`sync-sqlite` runs SQLite (compiled to WebAssembly) in a Web Worker, stores the database in the
Origin Private File System (OPFS), and synchronises it with a backend you control. Writes go
through named **mutators**: they apply instantly to the local database, are queued, pushed to
your server, and replayed on top of the server state after each pull (optimistic updates with
rebase).

- **Plain SQL** – query with a `sql` tagged template, no ORM.
- **Reactive queries** – subscribe to a query and get new rows whenever a table it reads changes,
  including changes made in other tabs.
- **Multi-tab** – one tab is elected leader and owns the database; the other tabs talk to it over
  `BroadcastChannel`. Leadership moves automatically when a tab closes.
- **Optional encryption** – the database file can be encrypted (SQLite3MultipleCiphers, ChaCha20).
- **Migrations** – versioned with `PRAGMA user_version`.
- **Bring your own backend** – you implement a two-method `Syncer` (`push` / `pull`).

## Installation

```sh
npm install @gwendalf/sync-sqlite
# or
pnpm add @gwendalf/sync-sqlite
```

The package ships a `.wasm` file and a worker loaded with `new URL(..., import.meta.url)`, so use a
bundler that supports that pattern (Vite, webpack 5, …). With Vite, add
[`vite-plugin-wasm`](https://github.com/Menci/vite-plugin-wasm) (excluding the package from
dependency pre-bundling avoids broken worker/wasm URLs):

```ts
// vite.config.ts
import wasm from "vite-plugin-wasm";

export default {
  plugins: [wasm()],
  optimizeDeps: { exclude: ["@gwendalf/sync-sqlite"] },
};
```

Requires a browser with OPFS, Web Locks (`navigator.locks`) and `BroadcastChannel`.

## Quick start

```ts
import {
  BrowserPlatform,
  SyncEngine,
  decodeJson,
  defineMutators,
  encodeJson,
  sql,
  type DBHandle,
  type Syncer,
} from "@gwendalf/sync-sqlite";

// 1. How the client talks to your server
const syncer: Syncer = {
  async push(request) {
    // encodeJson / decodeJson: JSON that carries blobs (see Blobs)
    await fetch("/api/push", { method: "POST", body: encodeJson(request) });
  },
  async pull(request) {
    const res = await fetch("/api/pull", {
      method: "POST",
      body: encodeJson(request),
    });
    return decodeJson(await res.text());
  },
};

// 2. Every write is a named mutator. It must be deterministic: it is replayed after each pull.
const mutators = defineMutators({
  addTodo: async (db: DBHandle, todo: { id: string; title: string }) => {
    await db.sql(
      sql`INSERT INTO todos (id, title, done) VALUES (${todo.id}, ${todo.title}, 0)`,
    );
  },
  toggleTodo: async (db: DBHandle, id: string) => {
    await db.sql(sql`UPDATE todos SET done = NOT done WHERE id = ${id}`);
  },
});

// 3. Open the database
const platform = new BrowserPlatform({ dbName: "my-app.sqlite" });
await platform.start();

const engine = await SyncEngine.create(platform, {
  syncer,
  mutators,
  migrations: [
    {
      version: 1,
      run: (db) =>
        db.exec(
          `CREATE TABLE todos (id TEXT PRIMARY KEY, title TEXT NOT NULL, done INTEGER NOT NULL)`,
        ),
    },
  ],
});

// 4. Write (local first, then synced in the background)
await engine.mutate.addTodo({ id: crypto.randomUUID(), title: "Buy milk" });

// 5. Read
const { rows } = await engine.sql<{ id: string; title: string }>(
  sql`SELECT * FROM todos`,
);

// 6. Or read reactively
const { data, unlisten } = await engine.reactiveQuery<{
  id: string;
  title: string;
}>(sql`SELECT * FROM todos WHERE done = 0`, {
  onChange: (rows) => render(rows),
});
```

## API

### `new BrowserPlatform(options)` / `platform.start()`

| Option          | Type                                        | Description                                                                                                      |
| --------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `dbName`        | `string`                                    | Database file name in OPFS (`":memory:"` for an in-memory database).                                             |
| `namespace`     | `string?`                                   | Prefix of the locks and channels used between tabs. Defaults to `dbName`.                                        |
| `encryptionKey` | `string \| () => string \| Promise<string>` | Encrypts the database. Omitted: stored in plain text. All tabs must use the same key, otherwise `start()` fails. |
| `onError`       | `(err: Error) => void`                      | Called if this tab becomes leader after `start()` and cannot open the database.                                  |

`start()` resolves once a leader (this tab or another) has the database open. `close()` releases it.

### `SyncEngine.create(platform, config)`

| Config          | Type                           | Description                                                                                    |
| --------------- | ------------------------------ | ---------------------------------------------------------------------------------------------- |
| `syncer`        | `Syncer`                       | Your transport to the server (see below).                                                      |
| `mutators`      | `MutatorsConfig`               | Named write functions, usually built with `defineMutators`.                                    |
| `localMutators` | `LocalMutatorsConfig?`         | Named writes to local-only tables, never synced (see [Local mutators](#local-mutators)).       |
| `migrations`    | `Migration[]?`                 | `{ version, run(db) }`, applied in order, tracked with `PRAGMA user_version`.                  |
| `autoSync`      | `boolean?` (default `true`)    | Run `sync()` after each mutation.                                                              |
| `onSync`        | `(result: SyncResult) => void` | Called after every sync with `{ ok: true }` or `{ ok: false, error }`. Logs errors by default. |
| `pullLimit`     | `number?`                      | Maximum number of rows wanted per pull response, sent as `limit`. A hint for servers that page their responses (see [Partial pulls](#partial-pulls)). |
| `seed`          | `() => Seed \| Promise<Seed>`  | A database file to start a new database from, instead of pulling everything (see [Seeding](#seeding)). |

Instance methods:

- `engine.mutate.<name>(payload)` – runs the mutator in a transaction, records it for push, and
  notifies reactive queries of the tables it wrote.
- `engine.local.<name>(payload)` – runs a local mutator in a transaction and notifies reactive
  queries of the tables it wrote. Nothing is recorded for push.
- `engine.sql<T>(query, { committed? })` – read-only query, resolves to `{ rows: T[] }`. Meant for
  debugging and one-off reads: by default it does not wait for a running mutation or rebase, so it
  may see changes that are rolled back afterwards. With `committed: true` it waits for them and
  only sees committed data. Use `reactiveQuery` to read data, and mutators to write it.
- `engine.reactiveQuery<T>(query, { onChange, onError? })` – resolves to `{ data, unlisten }`.
  `onChange` is called with fresh rows when a table read by the query changes (locally, in
  another tab, or after a pull).
- `engine.sync()` – push pending mutations, then pull and rebase. When the server pages its
  response, `sync()` pulls every page, then once more to catch up (see [Partial pulls](#partial-pulls)).
- `engine.syncState()` – resolves to `{ isBootstrapping, progress? }`, see below.
- `engine.onSyncStateChange(cb)` – calls `cb` with the sync state after each pull response this
  engine applies (each page included). Only the pulls of this tab call it: another tab reads
  `syncState()` when its reactive queries change. Returns the function that removes it.
- `engine.exportDatabase()` – the database file as a `Uint8Array`.
- `engine.listDatabases()` / `engine.deleteDatabases(names)` – manage the files in OPFS.
- `engine.close()` – remove all reactive listeners.

### Mutators

A mutator is `async (db: DBHandle, payload) => void`, where `db.sql(query)` runs any SQL statement.
Annotate `db` as `DBHandle`: it is not inferred, because the payload type is checked instead. Payloads
are stored and sent to the server as JSON, so their type must be JSON-safe (checked at compile
time); `Uint8Array` is allowed too (see [Blobs](#blobs)). For other types, give a deserializer:

```ts
defineMutators({
  setDueDate: {
    fn: async (db: DBHandle, p: { id: string; due: Date }) => {
      /* ... */
    },
    deserialize: (raw: any) => ({ ...raw, due: new Date(raw.due) }),
  },
});
```

Mutators are re-executed when the client rebases on new server state, so they must only depend on
their payload and the database content (no `Date.now()`, `Math.random()`, or network calls inside).

### Local mutators

For data that is never synced (settings, UI state...). A local mutator has the same shape as a
mutator, and runs under the same lock in a transaction, but it is never pushed, reverted or replayed.
Its payload is never stored, so it does not need to be JSON-safe.

```ts
SyncEngine.create(platform, {
  syncer,
  mutators,
  localMutators: {
    setTheme: async (db, theme: string) => {
      await db.sql(
        sql`INSERT OR REPLACE INTO settings(key, value) VALUES ('theme', ${theme})`,
      );
    },
  },
});

await engine.local.setTheme("dark");
```

Do not write local data in a regular mutator: once the server acknowledges the mutation, its
changes are reverted and replaced by the server state, which does not hold local tables, so the
write is lost. Conversely, only write local tables in a local mutator: a change to a synced table is
never pushed, and the engine cannot tell which tables are synced.

### `sql` tagged template

```ts
sql`SELECT * FROM todos WHERE id = ${id}`;
// => { sql: "SELECT * FROM todos WHERE id = ?", params: [id] }
```

Interpolated values are always bound parameters, never concatenated into the SQL.

Values read back: `NULL` → `null`, `INTEGER` / `REAL` → `number`, `TEXT` → `string`,
`BLOB` → `Uint8Array`. A query with a single column gives the values themselves, not objects.

### Blobs

A `Uint8Array` (or an `ArrayBuffer`) bound as a parameter is stored as a `BLOB`, and a `BLOB`
column is read back as a `Uint8Array`:

```ts
const mutators = defineMutators({
  setAvatar: async (db: DBHandle, p: { userId: string; png: Uint8Array }) => {
    await db.sql(sql`UPDATE users SET avatar = ${p.png} WHERE id = ${p.userId}`);
  },
});

await engine.mutate.setAvatar({ userId, png: new Uint8Array(await file.arrayBuffer()) });
const { rows } = await engine.sql<Uint8Array>(sql`SELECT avatar FROM users WHERE id = ${userId}`);
```

Blobs are synced inline, with the rows and the mutations: they suit small files (thumbnails,
avatars, keys, signatures, up to about 1 MB each). Keep large files (photos, videos, PDFs) out of
the database: store them on your side (object storage…) and only sync their URL or hash.

- **Push**: the blobs of a mutation's payload are `Uint8Array` in `PushRequest.mutations[].args`.
- **Pull**: a cell of `TableMutation.records` is a blob when it is a `Uint8Array`. Any other
  array or object is stored as its JSON text.

JSON has no binary type: `encodeJson` / `decodeJson` (exported) are `JSON.stringify` /
`JSON.parse` writing each `Uint8Array` as `{ "$blob": "<base64>" }` and reading it back. A
`Syncer` speaking JSON decodes its pull responses with `decodeJson`: the engine itself does not
know the tag, and stores an undecoded `{ "$blob": … }` as JSON text. With a binary transport
(CBOR, MessagePack), send the `Uint8Array` as is. A payload holding an object
that is exactly `{ "$blob": <string> }` comes back as a `Uint8Array` on replay.

## Server protocol

You implement `Syncer`:

```ts
interface Syncer {
  push(request: PushRequest): Promise<void>;
  pull(request: PullRequest): Promise<PullResponse>;
}
```

**Push** – the client sends its pending mutations. The server should run the matching mutator
logic for each one, in order, and remember the last processed `id` for that `client_id`.

```ts
type PushRequest = {
  client_id: string;
  mutations: { id: number; name: string; args: unknown }[];
};
```

**Pull** – the client sends the last server version it knows; the server answers with the rows
changed since, its current version, and the last mutation id it has applied for this client.

```ts
type PullRequest = {
  client_id: string;
  version: string | null; // as received; null: the client has nothing yet
  cursor?: string; // the cursor of the previous page, sent back as received
  limit?: number; // `pullLimit`, a hint
  priority?: string[]; // tables wanted first, a hint: ignore the names you do not serve
};

type PullResponse =
  | {
      type: "changes";
      version: string; // opaque to the client; on a paged pull: the version of its first page, on every page
      last_mutation_id: number; // last mutation applied for client_id
      mutations: TableMutation[];
      cursor?: string; // present: this response is one page, more follow
      progress?: { done: number; total?: number }; // in your own unit, stored as is
    }
  | { type: "reset" };

type TableMutation = {
  op: "upsert" | "delete";
  table: string;
  pks: string[]; // primary key column names
  records: Record<string, unknown>[]; // full rows for upsert, key columns for delete
};
```

On pull, the client rolls back its local pending mutations, applies the server changes, drops the
mutations the server has acknowledged (`id <= last_mutation_id`), and replays the remaining ones on
top. Versions are opaque: the client stores them and sends them back, never parses nor orders
them. A response to a request made on a state that has changed since (another version or cursor,
after a concurrent pull) is ignored; the next pull gets its changes.

Mutations stay pending, and are pushed again, until a pull acknowledges them: the server must skip
the ids it has already processed for this `client_id`.

### Partial pulls

See [docs/backend.md](https://github.com/gwendalF/sqlite-sync/blob/main/docs/backend.md) for what the server must guarantee, and a PostgreSQL recipe.

A server that answers every pull in one response needs nothing more. For large volumes (the first
sync of a new device, a client offline for months), it can split its answer in pages:

- A response with a `cursor` is **partial**: the client applies its rows, stores the cursor (in the
  database, so a reload resumes from it), keeps its `version` and pulls again with the cursor.
  The cursor is opaque to the client.
- The response without `cursor` ends the sequence: its `version` is stored, and the client
  pulls once more, incrementally, from it.
- **`version` is the same on every page of a sequence: the version the server took before
  reading the first page** (`V0`), never its current version. The client only stores the one of
  the last page, but that one must be `V0`: the rows changed during the paging, behind the
  position, are only sent by the pull from `V0`. A last page answering a newer version loses
  them for good, without any error. See [what a version means](https://github.com/gwendalF/sqlite-sync/blob/main/docs/backend.md#what-a-version-means).
- Acknowledged mutations are not dropped until that incremental pull: a page may hold a row older
  than a mutation the server has already applied, the replay keeps the local value right meanwhile.
- `last_mutation_id` is sent on every response, but only a pull that neither sends nor receives a
  cursor drops mutations with it.
- `{ type: "reset" }`: the server cannot tell what changed since `version` (its history is
  purged), or cannot read the cursor. The client empties the tables the server has sent rows for
  (local-only tables are kept), keeps its pending mutations and pulls everything again from
  `version: null`. Never answer it to `version: null` without a cursor: the client would loop.

`priority` is computed by the client from the tables its mounted reactive queries read, those of
the latest mounted query first, so what the current screen shows arrives first. It holds every
table they read, local-only and virtual tables included: ignore the names you do not serve. It is
only sent on the first pull of a bootstrap (`version: null`) and with a cursor. A server paging
table by table serves the first table of `priority` it has not finished, and keeps one position
per table in its cursor, so a change of priority pauses a table without losing or repeating rows.

Each page is applied like a normal pull (in one transaction, with the pending mutations replayed
on top) and notifies the reactive queries, so the data shows up page by page. Pushes keep working
meanwhile.

`engine.syncState()` tells whether the local data is still incomplete:

```ts
const { isBootstrapping, progress } = await engine.syncState();
// isBootstrapping: pages are pending, or the catch-up pull after them
// progress: the last `progress` sent by the server, if any
```

Use it to show a banner, or to mark totals and dashboards as provisional. `progress` is stored and
returned as the server sent it: `done` and `total` are in the unit the server counts (rows,
events…), the client never computes with them.

Rows of different tables arrive in different pages, so a row can be there before the row it
references: prefer `LEFT JOIN` and a placeholder ("syncing…") in the UI. Foreign keys are only
checked at the end of each page (`PRAGMA defer_foreign_keys`), so a strict foreign key still fails
when its target comes in a later page.

### Seeding

A first pull of a large dataset applies every row: upserts, triggers, indexes, FTS. When the
backend can build the client's database itself, a new client can start from that file instead:

```ts
const engine = await SyncEngine.create(platform, {
  syncer,
  mutators,
  migrations,
  seed: async () => {
    const { version, url } = await (await fetch("/api/seed")).json();
    return {
      after: { version },
      bytes: (from) => fetchChunks(url, from), // the file's bytes from `from` on
    };
  },
});
```

- `seed` is only called when the database is new (no version, no cursor, no pending mutation), or
  when a seed was interrupted. The tabs creating an engine at once seed once.
- The file is a plain SQLite file of the client's schema: build it with the same migrations, so its
  `PRAGMA user_version` is one the client knows (a newer one is refused). The migrations it does not
  have run after it.
- For an encrypted database, its pages must reserve the cipher's bytes: build it with
  `SQLITE_FCNTL_RESERVE_BYTES` set to 32 (ChaCha20, the default cipher). The file is encrypted as it
  is written. Without them the seed is refused from its first bytes. See
  [building a seed file](https://github.com/gwendalF/sqlite-sync/blob/main/docs/backend.md#building-a-seed-file).
- `bytes(from)` gives the file from byte `from`, as an `AsyncIterable` or a `ReadableStream` of
  chunks of any size. How it travels (compression, protocol, CDN) is up to the app. The engine
  takes the chunks' buffers.
- An interrupted seed (reload, network) resumes at the next `create`, from the last 16 MB written:
  `bytes(from)` is then called with `from > 0`. With another file (another `after`), it starts
  over.
  Until then the database is half written: `create` without `seed` fails on it.
- `after` is where the pull goes on: `{ version }` (the version the file holds: an incremental pull
  follows) or `{ cursor }` (a paged pull goes on, e.g. for tables the file leaves out).
- The seeded database gets a client id of its own, whatever the file holds.

### A misbehaving server

A mistake in a backend rarely fails loudly: the client misses a row, forever. As a best effort,
the client checks what it can see and fails the sync with a `ProtocolError`, without applying the
response, when the server:

- answers `{ type: "reset" }` to `version: null` without cursor (the client would bootstrap again
  forever);
- answers with a `cursor` the cursor it was sent (the pull would never end);
- answers a page with another `version` than the page before it, the last page included (the
  rows changed during the paging would be lost).

The sync keeps failing, as long as the server answers the same way. The version is only checked
between pages the same engine applies one after the other: not across a reload, nor when another
tab applied the page before. None of this replaces the rules of [docs/backend.md](https://github.com/gwendalF/sqlite-sync/blob/main/docs/backend.md).

## Upgrading from 0.1.2

0.1.3 changed the pull protocol: `known_version` (a number) became `version` (an opaque string or
`null`), `server_version` became `version`, and the response has a `type`. Update the server and
the client together; an old client cannot read the new responses, so make it update (its pulls
fail, its database is kept).

Since versions are no longer numbers, the number the client stored is not reused: **the first pull
after the upgrade sends `version: null` on a database that already holds rows**. A bootstrap only
upserts, so a row deleted on the server since the last pull of the client stays on it, unless:

- the server bootstrap also sends the deletions (an event journal replayed from its start does), or
- a migration shipped with the upgrade empties the synced tables. The pending mutations are kept
  and replayed on top of the bootstrap:

```ts
migrations: [
  // ...
  { version: 7, run: (db) => db.exec("DELETE FROM todos; DELETE FROM projects;") },
],
```

From 0.1.1, also: since 0.1.2 `engine.sql` only reads (a write fails with `operation is not read
only`) and takes `{ committed? }` instead of a boolean. Write through mutators, or local mutators
for local-only tables; in tests, seed rows through the platform.

## Testing

`@gwendalf/sync-sqlite/testing` provides `createTestHub()` to run the engine in Node (e.g. with Vitest) with
an in-memory database and simulated tabs:

```ts
import { createTestHub } from "@gwendalf/sync-sqlite/testing";
import { SyncEngine } from "@gwendalf/sync-sqlite";

const hub = await createTestHub();
const engine = await SyncEngine.create(hub.newTab(), {
  syncer,
  mutators,
  autoSync: false,
});
// ...
await hub.settle(); // wait for cross-tab notifications
```

## License

Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or [MIT license](LICENSE-MIT),
at your option.
