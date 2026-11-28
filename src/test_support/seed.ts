/**
 * Seed helpers for the tests and the benchmark: build a seed file with the lib
 * itself, and stream one into a new client database.
 *
 * A seed file is what the backend would serve: a plain SQLite file, whose bytes
 * are streamed in order (`seedBegin`, `seedAppend`, `seedFinish`) and written as
 * the pages of the client's database itself. For an encrypted client (sqlite3mc, ChaCha20) each page must
 * reserve 32 bytes for the nonce and tag; reading the pages of an encrypted
 * database through `sqlite_dbpage` gives exactly that: its pages decrypted, the
 * reserved bytes kept.
 */
import type { Platform } from "../platform/platform";

/** The page size of a database file, from its header (1 stands for 65536) */
export const pageSizeOf = (file: Uint8Array) => {
  const size = (file[16] << 8) | file[17];
  return size === 1 ? 65536 : size;
};
/** The cipher's reserved bytes per page (sqlite3mc's default, ChaCha20: nonce 16 + tag 16) */
export const CHACHA20_RESERVED = 32;

export const exec = (p: Platform, sql: string, params: unknown[] = []) =>
  p.call("query", { sql, params, isReadonly: false });

export const rows = async <T = unknown>(p: Platform, sql: string, params: unknown[] = []) =>
  (await p.call("query", { sql, params, isReadonly: true })).rows as T[];

/** What the seed files hold: invoices, an index, a contentless FTS5 index and a secret */
export const SECRET = "very-secret-value-0123456789";
const WORDS = "ordinateur portable ecran clavier souris imprimante cable serveur licence maintenance".split(" ");

/**
 * Fills `p` with `invoices` rows (each with ~`pad` more bytes of label) in one
 * statement, so a large seed is built in seconds.
 */
export async function fillSeedSchema(p: Platform, invoices: number, pad = 0, schema = "main") {
  const s = schema;
  await exec(p, `CREATE TABLE ${s}.invoices (seq INTEGER PRIMARY KEY, buyer TEXT NOT NULL, labels TEXT NOT NULL, ttc INTEGER NOT NULL)`);
  await exec(p, `CREATE INDEX ${s}.invoices_ttc ON invoices(ttc)`);
  await exec(p, `CREATE VIRTUAL TABLE ${s}.invoices_fts USING fts5(buyer, labels, content = '', contentless_delete = 1)`);
  await exec(p, `CREATE TABLE ${s}.secrets (v TEXT NOT NULL)`);
  await exec(p, `INSERT INTO ${s}.secrets VALUES (?)`, [SECRET]);
  const word = (n: string) => `json_extract(?1, '$[' || (${n}) || ']')`;
  await exec(
    p,
    `WITH RECURSIVE g(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM g WHERE i < ?2)
     INSERT INTO ${s}.invoices SELECT i, 'Client ' || (i % 4000),
       ${word(`i % ${WORDS.length}`)} || ' ' || ${word(`(i / 7) % ${WORDS.length}`)} || ' ' || ${word(`(i / 13) % ${WORDS.length}`)} || ' ' || substr(hex(randomblob(?3)), 1, ?3),
       (i * 7919) % 1000000
     FROM g`,
    [JSON.stringify(WORDS), invoices, pad],
  );
  await exec(p, `INSERT INTO ${s}.invoices_fts (rowid, buyer, labels) SELECT seq, buyer, labels FROM ${s}.invoices`);
}

/** The database file `schema` of `p`, as plain pages (decrypted when encrypted) */
export async function readPages(p: Platform, schema = "main"): Promise<Uint8Array<ArrayBuffer>> {
  const pages = await rows<Uint8Array>(p, "SELECT data FROM sqlite_dbpage(?) ORDER BY pgno", [schema]);
  const size = pages[0].length;
  const file = new Uint8Array(pages.length * size);
  pages.forEach((page, i) => file.set(page, i * size));
  return file;
}

/** Byte 20 of the SQLite header: the bytes reserved at the end of each page */
export const reservedBytes = (file: Uint8Array) => file[20];

/**
 * Streams `file` from `from` (by default where seedBegin says to resume) in
 * chunks of `chunk` bytes, page aligned or not. Each chunk is a view of `file`:
 * the platform copies it before sending it.
 */
export async function appendSeed(p: Platform, file: Uint8Array, { from = 0, to = file.length, chunk = 16 << 20 } = {}) {
  for (let i = from; i < to; i += chunk) {
    await p.call("seedAppend", file.subarray(i, Math.min(i + chunk, to)));
  }
}

/** The whole seed of `file` into the database of `p`, resuming where a previous one stopped */
export async function seed(p: Platform, file: Uint8Array, { chunk = 16 << 20 } = {}) {
  const from = await p.call("seedBegin", { id: "seed" });
  await appendSeed(p, file, { from, chunk });
  await p.call("seedFinish", {});
}
