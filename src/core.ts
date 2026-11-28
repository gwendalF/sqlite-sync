import {
  Method,
  RpcArgs,
  RpcHandlers,
  RpcMethods,
  RustQuery,
} from "./messages.ts";
import init, { SqliteEngine } from "./sync_sqlite/sync_sqlite.js";
import { encodeJson, reviveBlobs } from "./blob.ts";

/** Mutator payloads are stored as JSON, blobs tagged: give them back as `Uint8Array`. */
const reviveArgs = <T extends { args: unknown }>(mutations: T[]): T[] => {
  for (const mutation of mutations) {
    mutation.args = reviveBlobs(mutation.args);
  }
  return mutations;
};

const makeHandlers = (engine: SqliteEngine): RpcHandlers => ({
  startMutate: () => engine.start_mutate(),
  endMutate: ({ name, args: payload }) =>
    engine.end_mutate(name, encodeJson(payload)),
  beginPull: () => engine.begin_pull(),
  endRebase: () => engine.end_rebasing(),
  startRebase: ({ request, response }) => {
    const mutations = engine.start_rebasing(request, response);
    return mutations && reviveArgs(mutations);
  },
  syncState: () => {
    const { is_bootstrapping, progress } = engine.sync_state();
    return progress
      ? { isBootstrapping: is_bootstrapping, progress }
      : { isBootstrapping: is_bootstrapping };
  },
  startCapture: () => engine.start_capture(),
  endReplay: (id: number) => engine.end_replay(id),
  query: (query: RustQuery) => {
    const { rows, is_readonly } = engine.sql_exec({
      sql: query.sql,
      params: query.params,
      is_readonly: query.isReadonly,
    });
    return { rows, isReadonly: is_readonly };
  },
  execMigration: ({ userVersion, batch }) =>
    engine.exec_migration(batch, userVersion),
  begin: () => engine.begin(),
  commit: () => engine.commit(),
  rollback: () => engine.rollback(),
  export: () => {
    const data = engine.export_db();
    if (data.buffer instanceof ArrayBuffer) {
      return data as Uint8Array<ArrayBuffer>;
    }

    return new Uint8Array(data);
  },
  close: () => engine.free(),
  listDatabases: () => engine.list_databases(),
  deleteDatabases: (databases) => engine.delete_databases(databases),
  pushRequest: () => {
    const request = engine.push_request();
    reviveArgs(request.mutations);
    return request;
  },
  rekey: (key) => engine.rekey(key),
  seedNeeded: () => engine.seed_needed(),
  seedInterrupted: () => engine.seed_interrupted(),
  seedBegin: ({ id, maxUserVersion }) => engine.seed_begin(id, maxUserVersion),
  seedAppend: (bytes) => engine.seed_append(bytes),
  seedFinish: ({ version, cursor }) => engine.seed_finish(version, cursor),
});

export type WasmSource = Parameters<typeof init>[0];

export class SqliteDB {
  private constructor(private readonly handlers: RpcHandlers) {}

  static create = async (
    name: string,
    opts?: { wasm?: WasmSource; encryptionKey?: string },
  ): Promise<SqliteDB> => {
    await init(opts?.wasm ? { module_or_path: opts.wasm } : undefined);

    const rust = await SqliteEngine.create(name, opts?.encryptionKey);
    return new SqliteDB(makeHandlers(rust));
  };

  handle = async <M extends Method>(
    method: M,
    ...args: RpcArgs<M>
  ): Promise<RpcMethods[M]["result"]> => {
    return this.handlers[method](args[0]);
  };
}
