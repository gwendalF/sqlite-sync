import { Query } from "./messages.ts";
import { Syncer } from "./syncer.ts";

export type DBHandle = {
  sql: (query: Query) => Promise<unknown[]>;
};

export type MigrationHandle = {
  exec: (migration: string) => Promise<void>;
};

export type MutatorFn<P = any> = (db: DBHandle, payload: P) => Promise<void>;

export type DeserMutator<P = any> = {
  fn: MutatorFn<P>;
  deserialize: (payload: unknown) => P;
};

export type MutatorConfig = MutatorFn<any> | DeserMutator<any>;

export type MutatorsConfig = Record<string, MutatorConfig>;

type PayloadArgs<C> = C extends { fn: infer F }
  ? PayloadArgs<F>
  : C extends (db: DBHandle, ...rest: infer R) => Promise<void>
    ? R
    : never;

type JSONPrimitive = string | number | boolean | null;
/** What a mutator payload may hold: JSON, plus `Uint8Array` for blobs. */
type JsonSafe<T> = T extends JSONPrimitive
  ? T
  : T extends Uint8Array
    ? T
  : T extends Function
    ? never
    : T extends readonly (infer U)[]
      ? readonly JsonSafe<U>[]
      : T extends object
        ? { [K in keyof T]: JsonSafe<T[K]> }
        : never;

export type ValidateMutators<M extends MutatorsConfig> = {
  [K in keyof M]: M[K] extends MutatorFn<infer P>
    ? P extends JsonSafe<P>
      ? M[K]
      : MutatorFn<JsonSafe<P>>
    : M[K] extends { fn: MutatorFn<infer P> }
      ? DeserMutator<P>
      : never;
};

export type PublicMutators<M extends MutatorsConfig> = {
  [K in keyof M]: (...args: PayloadArgs<M[K]>) => Promise<void>;
};

/**
 * Mutators of local-only tables (settings, UI state...): run under the lock in a
 * transaction and notify reactive queries, but are never pushed, reverted or replayed.
 * Their payload is never stored, so it does not need to be JSON-safe.
 */
export type LocalMutatorsConfig<
  L extends LocalMutatorsArgs = LocalMutatorsArgs,
> = {
  [K in keyof L]: (db: DBHandle, ...args: L[K]) => Promise<void>;
};

/**
 * Payload arguments of each local mutator. Inferred from the functions themselves, so
 * `db` is typed without annotation and the payload type comes from the function.
 */
export type LocalMutatorsArgs = Record<string, unknown[]>;

export type PublicLocalMutators<L extends LocalMutatorsArgs> = {
  [K in keyof L]: (...args: L[K]) => Promise<void>;
};

export type Config<
  M extends MutatorsConfig = MutatorsConfig,
  L extends LocalMutatorsArgs = {},
> = {
  syncer: Syncer;
  mutators: M;
  localMutators?: LocalMutatorsConfig<L>;
  migrations?: Migration[];
  autoSync?: boolean;
  onSync?: (result: SyncResult) => void;
  /**
   * Maximum number of rows wanted in one pull response, sent to the server as
   * `limit`. Only a hint: a server that pages its responses (`cursor`) decides.
   */
  pullLimit?: number;
};

export type SyncResult = { ok: true } | { ok: false; error: unknown };

export type ValidatedConfig<
  M extends MutatorsConfig,
  L extends LocalMutatorsArgs = {},
> = Config<M, L> & {
  mutators: NoInfer<ValidateMutators<M>>;
};

export type Migration = {
  version: number;
  run: (db: MigrationHandle) => Promise<void>;
};

export type { Syncer, Query };

export const defineMutators = <M extends MutatorsConfig>(
  mutators: ValidatedConfig<M>["mutators"],
) => mutators;
