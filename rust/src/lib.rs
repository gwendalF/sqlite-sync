use std::{collections::BTreeMap, pin::Pin, ptr::NonNull};

use rusqlite::{
    params,
    session::{invert_strm, ConflictAction, ConflictType, Session},
};
use serde::{Deserialize, Serialize};
use sqlite_wasm_rs::{vfs::VfsFilesManager, WasmOsCallback};
use sqlite_wasm_vfs::sahpool::OpfsSAHPoolCfgBuilder;
use wasm_bindgen::prelude::wasm_bindgen;

use crate::value::SqlValue;
use crate::WasmError::Sql;

mod value;

pub enum WasmError {
    Sql(String),
    Serde(String),
    Other(String),
    /// The OPFS files of the database are held by another context (the worker
    /// of a page just left, typically). Thrown to JS as an Error named
    /// `DatabaseLockedError`.
    DatabaseLocked(String),
    /// The database is encrypted and the key is missing or invalid. Thrown to
    /// JS as an Error named `KeyMismatchError`.
    KeyMismatch(String),
}

impl std::fmt::Display for WasmError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            WasmError::Sql(s)
            | WasmError::Serde(s)
            | WasmError::Other(s)
            | WasmError::DatabaseLocked(s)
            | WasmError::KeyMismatch(s) => f.write_str(s),
        }
    }
}

impl From<WasmError> for wasm_bindgen::JsValue {
    fn from(value: WasmError) -> Self {
        match value {
            WasmError::Sql(s) => wasm_bindgen::JsValue::from_str(&s),
            WasmError::Other(s) => wasm_bindgen::JsValue::from_str(&s),
            WasmError::Serde(s) => wasm_bindgen::JsValue::from_str(&s),
            WasmError::DatabaseLocked(s) => named_error("DatabaseLockedError", &s),
            WasmError::KeyMismatch(s) => named_error("KeyMismatchError", &s),
        }
    }
}

/// A JS Error named after the class of src/errors.ts the worker turns it into
fn named_error(name: &str, message: &str) -> wasm_bindgen::JsValue {
    let error = js_sys::Error::new(message);
    error.set_name(name);
    error.into()
}

impl From<rusqlite::Error> for WasmError {
    fn from(value: rusqlite::Error) -> Self {
        WasmError::Sql(value.to_string())
    }
}

impl From<sqlite_wasm_vfs::sahpool::OpfsSAHError> for WasmError {
    fn from(value: sqlite_wasm_vfs::sahpool::OpfsSAHError) -> Self {
        use wasm_bindgen::JsCast;
        // OPFS refuses an access handle on a file another context has open
        let locked = match &value {
            sqlite_wasm_vfs::sahpool::OpfsSAHError::Opfs { value, .. } => value
                .dyn_ref::<web_sys::DomException>()
                .is_some_and(|e| e.name() == "NoModificationAllowedError"),
            _ => false,
        };
        if locked {
            WasmError::DatabaseLocked(value.to_string())
        } else {
            WasmError::Sql(value.to_string())
        }
    }
}

impl From<serde_wasm_bindgen::Error> for WasmError {
    fn from(value: serde_wasm_bindgen::Error) -> Self {
        WasmError::Serde(value.to_string())
    }
}

pub type Result<T> = std::result::Result<T, WasmError>;

#[wasm_bindgen(typescript_custom_section)]
const TYPES: &'static str = include_str!("types.ts");

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "SqlQuery")]
    pub type JsSqlQuery;

    #[wasm_bindgen(typescript_type = "SqlResult")]
    pub type JsSqlResult;

    #[wasm_bindgen(typescript_type = "PullRequest")]
    pub type JsPullRequest;

    #[wasm_bindgen(typescript_type = "PullResponse")]
    pub type JsPullResponse;

    #[wasm_bindgen(typescript_type = "LocalMutations")]
    pub type JsLocalMutations;

    #[wasm_bindgen(typescript_type = "PushRequest")]
    pub type JsPushRequest;

    #[wasm_bindgen(typescript_type = "SyncState")]
    pub type JsSyncState;

    #[wasm_bindgen(js_namespace = console)]
    fn log(s: &str);
}

#[allow(unused_macros)]
macro_rules! console_log {
    ($($t:tt)*) => (log(&format_args!($($t)*).to_string()))
}

/// Bound parameters per statement: SQLITE_MAX_VARIABLE_NUMBER (32766 since SQLite 3.32)
const MAX_PARAMS: usize = 32766;
const ENCRYPTED_VFS: &str = "multipleciphers-opfs-sahpool";

/// OPFS directory holding one SAH pool per database.
const POOL_ROOT: &str = "sync-sqlite";

/// A pool locks every file of its directory for its worker, so each database
/// gets its own: two tabs can open two databases at the same time.
fn pool_directory(db_path: &str) -> Result<String> {
    let name = db_path.trim_start_matches('/');
    if name.is_empty() || name == "." || name == ".." || name.contains('/') {
        return Err(WasmError::Other(format!(
            "invalid database name {db_path:?}: expected a file name without '/'"
        )));
    }
    Ok(format!("{POOL_ROOT}/{name}"))
}

/// An encrypted database opened with no key or a wrong key only fails on the
/// first page read (SQLITE_NOTADB), so force one and report it clearly.
/// Opens the database, encrypted with `key` when given.
fn open_connection(db_path: &str, key: Option<&str>) -> Result<rusqlite::Connection> {
    let conn = if db_path.contains(":memory:") {
        if key.is_some() {
            return Err(WasmError::Other(String::from(
                "encryption is not supported for in-memory databases",
            )));
        }
        rusqlite::Connection::open(db_path)?
    } else {
        // sqlite3mc only wraps the VFS that was the default when SQLite was
        // initialised (the memory VFS). Naming "multipleciphers-<vfs>" makes
        // sqlite3mc create the encryption shim around opfs-sahpool on open.
        // Without a key the shim is a pass-through and the file stays plain.
        rusqlite::Connection::open_with_flags_and_vfs(
            db_path,
            rusqlite::OpenFlags::default(),
            ENCRYPTED_VFS,
        )?
    };
    if let Some(key) = key {
        // must be the very first statement on the connection
        conn.pragma_update(None, "key", key)?;
    }
    check_readable(&conn)?;
    Ok(conn)
}

/// sync-sqlite's own tables, and the client id (created the first time).
fn init_own_tables(conn: &rusqlite::Connection) -> Result<String> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value NOT NULL);
        CREATE TABLE IF NOT EXISTS pending_mutations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, args BLOB, changeset BLOB NOT NULL);",
    )?;
    match conn.query_one("SELECT value FROM config WHERE key = 'client_id'", (), |row| row.get(0)) {
        Ok(client_id) => Ok(client_id),
        Err(rusqlite::Error::QueryReturnedNoRows) => {
            let client_id = uuid::Uuid::now_v7().to_string();
            conn.execute(
                "INSERT INTO config (key, value) VALUES (?,?)",
                params!["client_id", client_id],
            )?;
            Ok(client_id)
        }
        Err(e) => Err(e.into()),
    }
}

/// The file holding a seed in progress (its position, page 1), next to the
/// database: the database itself is being overwritten.
fn seed_state_path(db_path: &str) -> String {
    format!("{db_path}-seed")
}

/// The pool names its files by their full path: with or without the leading '/'.
fn pool_contains(pool: &sqlite_wasm_vfs::sahpool::OpfsSAHPoolUtil, name: &str) -> Result<bool> {
    let bare = name.trim_start_matches('/');
    Ok(pool.contains(bare)? || pool.contains(&format!("/{bare}"))?)
}

fn pool_remove(pool: &sqlite_wasm_vfs::sahpool::OpfsSAHPoolUtil, name: &str) -> Result<()> {
    let bare = name.trim_start_matches('/');
    for name in [bare.to_string(), format!("/{bare}")] {
        pool.remove(&name)?;
    }
    Ok(())
}

fn check_readable(conn: &rusqlite::Connection) -> Result<()> {
    match conn.query_row("SELECT count(*) FROM sqlite_schema", (), |_| Ok(())) {
        Ok(()) => Ok(()),
        Err(rusqlite::Error::SqliteFailure(e, _))
            if e.code == rusqlite::ErrorCode::NotADatabase =>
        {
            Err(WasmError::KeyMismatch(String::from(
                "cannot read database: it is encrypted and the key is missing or invalid",
            )))
        }
        Err(e) => Err(e.into()),
    }
}

#[derive(Deserialize, Debug)]
pub struct SqlQuery {
    pub sql: String,
    pub params: Vec<SqlValue>,
    pub is_readonly: bool,
}

#[wasm_bindgen]
pub struct SqliteEngine {
    client_id: String,
    connection: Pin<Box<rusqlite::Connection>>,
    /// To open the database again: a seed recreates it, then replaces its pages.
    db_path: String,
    encryption_key: Option<String>,
    pool: Option<sqlite_wasm_vfs::sahpool::OpfsSAHPoolUtil>,
    /// Version of the last complete pull, opaque. `None`: nothing pulled yet.
    version: Option<String>,
    /// Cursor of the partial pull in progress, as last committed.
    cursor: Option<String>,
    push_state: PushState,
    /// The seed in progress, once begun in this worker.
    seed: Option<Seed>,
}

/// A database file being streamed into the database itself.
struct Seed {
    /// The schema version the client knows (its last migration): a file of a
    /// newer one is refused at its page 1.
    max_user_version: Option<u32>,
    /// Page 1, written last: its length is the page size.
    page1: Option<Vec<u8>>,
    /// Bytes of the file committed to the target (page 1 kept aside included).
    committed: u64,
    /// Bytes received after them, less than a page.
    pending: Vec<u8>,
}

fn no_seed() -> WasmError {
    WasmError::Other(String::from("no seed in progress"))
}

/// The page holding the byte at 1 GiB (SQLite's PENDING_BYTE), reserved for
/// the file locks: never used for data, in any database larger than 1 GiB. A
/// seed of that size has it empty, and must not write it.
fn lock_byte_page(page_size: usize) -> i64 {
    (0x4000_0000 / page_size) as i64 + 1
}

/// The page size of a database file, from its header (1 stands for 65536).
fn page_size_of(header: &[u8]) -> usize {
    match u16::from_be_bytes([header[16], header[17]]) {
        1 => 65536,
        size => size as usize,
    }
}

/// Keys of `seed_state.progress`: what a seed interrupted resumes from.
const SEED_ID: &str = "id";
const SEED_PAGE1: &str = "page1";
const SEED_COMMITTED: &str = "committed";

/// Keys of the `config` table holding the pull state.
const VERSION: &str = "version";
const PULL_CURSOR: &str = "pull_cursor";
const PULL_PROGRESS: &str = "pull_progress";
/// Set from the first partial page until the incremental pull that follows the last one.
const BOOTSTRAPPING: &str = "bootstrapping";

/// Tables the server has written to (JSON array): what a reset empties, local tables are kept.
const SYNCED_TABLES: &str = "synced_tables";

#[derive(Serialize)]
pub struct SqlOutput<'a> {
    rows: SqlRows<'a>,
    is_readonly: bool,
}

/// A row of a result: the value itself when the statement has one column, else an
/// object keyed by column name.
pub enum SqlRow {
    Single(SqlValue),
    Columns(Vec<SqlValue>),
}

/// Serializes the rows of one statement, sharing its column names.
struct SqlRows<'a> {
    columns: &'a [String],
    rows: Vec<SqlRow>,
}

impl Serialize for SqlRows<'_> {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        use serde::ser::{SerializeMap, SerializeSeq};
        struct Row<'a>(&'a [String], &'a SqlRow);
        impl Serialize for Row<'_> {
            fn serialize<S: serde::Serializer>(
                &self,
                serializer: S,
            ) -> std::result::Result<S::Ok, S::Error> {
                match self.1 {
                    SqlRow::Single(value) => value.serialize(serializer),
                    SqlRow::Columns(values) => {
                        let mut map = serializer.serialize_map(Some(values.len()))?;
                        for (column, value) in self.0.iter().zip(values) {
                            map.serialize_entry(column, value)?;
                        }
                        map.end()
                    }
                }
            }
        }
        let mut seq = serializer.serialize_seq(Some(self.rows.len()))?;
        for row in &self.rows {
            seq.serialize_element(&Row(self.columns, row))?;
        }
        seq.end()
    }
}

#[derive(Serialize)]
pub struct PullRequest {
    client_id: String,
    /// Sent as `null` when the client has nothing yet.
    version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cursor: Option<String>,
}

/// The part of the request a response answers, to detect stale responses.
#[derive(Deserialize)]
pub struct PullRequestEcho {
    version: Option<String>,
    cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum PullResponse {
    Changes {
        version: String,
        last_mutation_id: usize,
        mutations: Vec<TableMutation>,
        /// Present on a partial response: pull again with it.
        cursor: Option<String>,
        progress: Option<serde_json::Value>,
    },
    /// The server cannot answer from `version`: drop the replicated data.
    Reset,
}

#[derive(Serialize)]
pub struct SyncState {
    is_bootstrapping: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    progress: Option<serde_json::Value>,
}

#[derive(Serialize)]
pub struct LocalMutation {
    id: usize,
    name: String,
    args: Option<serde_json::Value>,
}

#[derive(Serialize)]
pub struct PushRequest {
    client_id: String,
    mutations: Vec<LocalMutation>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MutationOp {
    Upsert,
    Delete,
}

#[derive(Deserialize)]
pub struct TableMutation {
    op: MutationOp,
    table: String,
    pks: Vec<String>,
    records: Vec<BTreeMap<String, SqlValue>>,
}

#[derive(Clone, Debug)]
pub struct Mutation {
    id: usize,
    name: String,
    args: Option<serde_json::Value>,
    changeset: Vec<u8>,
}

enum PushState {
    Idle,
    InProgress { session: NonNull<Session<'static>> },
}

struct RollbackErr<'a> {
    reason: String,
    conn: &'a rusqlite::Connection,
}

impl<'a> Drop for RollbackErr<'a> {
    fn drop(&mut self) {
        let _ = self.conn.execute("ROLLBACK", ());
    }
}

impl<'a> From<RollbackErr<'a>> for WasmError {
    fn from(value: RollbackErr<'a>) -> Self {
        Sql(value.reason.clone())
    }
}

#[wasm_bindgen]
impl SqliteEngine {
    #[wasm_bindgen]
    pub async fn create(db_path: &str, encryption_key: Option<String>) -> Result<Self> {
        let encryption_key = encryption_key.filter(|k| !k.is_empty());
        let in_memory = db_path.contains(":memory:");

        let pool = if !in_memory {
            let cfg = OpfsSAHPoolCfgBuilder::new()
                .directory(&pool_directory(db_path)?)
                .build();
            let pool = sqlite_wasm_vfs::sahpool::install::<WasmOsCallback>(&cfg, true).await?;
            Some(pool)
        } else {
            None
        };

        let conn = open_connection(db_path, encryption_key.as_deref())?;
        // A seed interrupted: the database is half written, its own tables
        // overwritten. Nothing reads them until the seed is resumed and finished.
        let seeding = match &pool {
            Some(pool) => pool_contains(pool, &seed_state_path(db_path))?,
            None => false,
        };
        let (client_id, version, cursor) = if seeding {
            (String::new(), None, None)
        } else {
            let client_id = init_own_tables(&conn)?;
            let (version, cursor) = Self::read_pull_state(&conn)?;
            (client_id, version, cursor)
        };

        Ok(SqliteEngine {
            client_id,
            connection: Box::pin(conn),
            db_path: db_path.to_string(),
            encryption_key,
            pool,
            version,
            cursor,
            push_state: PushState::Idle,
            seed: None,
        })
    }

    fn read_pull_state(
        conn: &rusqlite::Connection,
    ) -> rusqlite::Result<(Option<String>, Option<String>)> {
        let version = Self::config_get::<String>(conn, VERSION)?;
        let cursor = Self::config_get::<String>(conn, PULL_CURSOR)?;
        Ok((version, cursor))
    }

    fn config_get<T: rusqlite::types::FromSql>(
        conn: &rusqlite::Connection,
        key: &str,
    ) -> rusqlite::Result<Option<T>> {
        let mut stmt = conn.prepare_cached("SELECT value FROM config WHERE key = ?")?;
        match stmt.query_row((key,), |row| row.get(0)) {
            Ok(v) => Ok(Some(v)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// `None` deletes the key.
    fn config_set(&self, key: &str, value: Option<rusqlite::types::Value>) -> rusqlite::Result<()> {
        match value {
            Some(value) => {
                let mut stmt = self.connection.prepare_cached(
                    "INSERT INTO config (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                )?;
                stmt.execute(params![key, value])?;
            }
            None => {
                let mut stmt = self
                    .connection
                    .prepare_cached("DELETE FROM config WHERE key = ?")?;
                stmt.execute((key,))?;
            }
        }
        Ok(())
    }

    #[wasm_bindgen]
    pub fn free(self) {
        drop(self);
    }

    #[wasm_bindgen]
    pub fn sql_exec(&self, query: JsSqlQuery) -> Result<JsSqlResult> {
        let query: SqlQuery = serde_wasm_bindgen::from_value(query.into())?;
        let mut stmt = self.connection.prepare_cached(&query.sql)?;
        let is_readonly = stmt.readonly();
        if query.is_readonly && !is_readonly {
            return Err(WasmError::Other(String::from("operation is not read only")));
        }

        let cols: Vec<_> = stmt.column_names().map(|c| c.to_string()).collect();

        let rows: Vec<_> = stmt
            .query_map(rusqlite::params_from_iter(query.params), |row| {
                if cols.len() == 1 {
                    return Ok(SqlRow::Single(SqlValue::from_ref(row.get_ref(0)?)));
                }
                (0..cols.len())
                    .map(|i| Ok(SqlValue::from_ref(row.get_ref(i)?)))
                    .collect::<rusqlite::Result<_>>()
                    .map(SqlRow::Columns)
            })?
            .collect::<std::result::Result<Vec<_>, rusqlite::Error>>()?;

        let serializer = serde_wasm_bindgen::Serializer::new()
            .serialize_maps_as_objects(true)
            .serialize_missing_as_null(true);
        let rows = SqlRows {
            columns: &cols,
            rows,
        };
        let result = SqlOutput { rows, is_readonly }.serialize(&serializer)?;
        Ok(result.into())
    }

    /// Seed: whether there is one to do: the database is new (no version, no
    /// cursor, no pending mutation), or a seed was interrupted. No side effect.
    #[wasm_bindgen]
    pub fn seed_needed(&self) -> Result<bool> {
        Ok(self.seed_interrupted()? || (self.pool.is_some() && self.is_new()?))
    }

    /// Seed: an interrupted one left the database half written: only finishing
    /// it makes it usable. No side effect.
    #[wasm_bindgen]
    pub fn seed_interrupted(&self) -> Result<bool> {
        match &self.pool {
            Some(pool) => pool_contains(pool, &seed_state_path(&self.db_path)),
            None => Ok(false),
        }
    }

    /// Seed: starts, or resumes, streaming the database file `id` into this
    /// database, which must be new. Returns the byte of the file to send next
    /// with `seed_append`: 0, or where an interrupted seed of the same file left
    /// off (an interrupted seed of another file starts over).
    #[wasm_bindgen]
    pub fn seed_begin(&mut self, id: &str, max_user_version: Option<u32>) -> Result<f64> {
        if !self.seed_needed()? {
            return Err(WasmError::Other(String::from(
                "seed: the database is not new (it has synced, or has pending mutations)",
            )));
        }
        if self.seed.take().is_none() {
            self.attach_seed_state()?;
            self.connection.execute_batch(
                "CREATE TABLE IF NOT EXISTS seed_state.progress (key TEXT PRIMARY KEY, value NOT NULL)",
            )?;
        }
        if self.seed_progress::<String>(SEED_ID)?.as_deref() != Some(id) {
            let tx = self.connection.transaction()?;
            tx.execute("DELETE FROM seed_state.progress", ())?;
            tx.execute("INSERT INTO seed_state.progress (key, value) VALUES (?, ?)", (SEED_ID, id))?;
            tx.commit()?;
        }
        let page1 = self.seed_progress::<Vec<u8>>(SEED_PAGE1)?;
        let committed = self.seed_progress::<i64>(SEED_COMMITTED)?.unwrap_or(0) as u64;
        self.seed = Some(Seed { max_user_version, page1, committed, pending: Vec::new() });
        Ok(committed as f64)
    }

    /// Read from the database, not from this engine's copy: another tab's engine
    /// may have pulled or mutated since this one opened.
    fn is_new(&self) -> Result<bool> {
        let (version, cursor) = Self::read_pull_state(&self.connection)?;
        let pending: i64 =
            self.connection.query_one("SELECT count(*) FROM pending_mutations", (), |row| row.get(0))?;
        Ok(version.is_none() && cursor.is_none() && pending == 0)
    }

    fn seed_progress<T: rusqlite::types::FromSql>(&self, key: &str) -> rusqlite::Result<Option<T>> {
        match self.connection.query_row(
            "SELECT value FROM seed_state.progress WHERE key = ?",
            (key,),
            |row| row.get(0),
        ) {
            Ok(v) => Ok(Some(v)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Seed: the next bytes of the file, of any length. Whole pages are written
    /// into the database in one transaction (encrypted on the way when it is);
    /// the rest of a page waits for the next call. Page 1 is kept aside until
    /// `seed_finish`.
    #[wasm_bindgen]
    pub fn seed_append(&mut self, bytes: &[u8]) -> Result<()> {
        if bytes.is_empty() {
            // never meant: a buffer detached by a transfer arrives empty
            return Err(WasmError::Other(String::from("seed chunk: no bytes")));
        }
        let mut seed = self.seed.take().ok_or_else(no_seed)?;
        let result = self.seed_write(&mut seed, bytes);
        self.seed = Some(seed);
        result
    }

    fn seed_write(&mut self, seed: &mut Seed, bytes: &[u8]) -> Result<()> {
        seed.pending.extend_from_slice(bytes);
        let first_page = seed.page1.is_none();
        if first_page {
            if seed.pending.len() < 100 {
                return Ok(()); // the header is not there yet
            }
            let needed = self.main_reserved_bytes()?;
            let reserved = seed.pending[20];
            if reserved < needed {
                seed.pending.clear();
                return Err(WasmError::Other(format!(
                    "seed file reserves {reserved} bytes per page, {needed} needed by the encrypted database"
                )));
            }
            let user_version = u32::from_be_bytes([
                seed.pending[60],
                seed.pending[61],
                seed.pending[62],
                seed.pending[63],
            ]);
            if let Some(max) = seed.max_user_version.filter(|max| user_version > *max) {
                seed.pending.clear();
                return Err(WasmError::Other(format!(
                    "seed file schema version {user_version} is newer than this client's ({max})"
                )));
            }
            let page_size = page_size_of(&seed.pending);
            if seed.pending.len() < page_size {
                return Ok(());
            }
            self.recreate_empty(page_size)?;
            seed.page1 = Some(seed.pending.drain(..page_size).collect());
            seed.committed = page_size as u64;
        }
        let page_size = seed.page1.as_ref().map_or(0, Vec::len);
        let whole = seed.pending.len() / page_size * page_size;
        if whole > 0 {
            let first_pgno = seed.committed / page_size as u64 + 1;
            let tx = self.connection.transaction()?;
            {
                let mut stmt = tx.prepare_cached(
                    "INSERT INTO sqlite_dbpage(pgno, data, schema) VALUES (?, ?, 'main')",
                )?;
                let lock_page = lock_byte_page(page_size);
                for (i, page) in seed.pending[..whole].chunks_exact(page_size).enumerate() {
                    let pgno = first_pgno as i64 + i as i64;
                    if pgno == lock_page {
                        continue; // never used by SQLite: writing it corrupts the database
                    }
                    stmt.execute(params![pgno, page])?;
                }
            }
            tx.commit()?;
            seed.pending.drain(..whole);
            seed.committed += whole as u64;
        }
        if whole > 0 || first_page {
            // After the pages, in a transaction of its own: a crash in between
            // leaves the position behind the pages, never ahead, and writing a
            // page again is harmless.
            let tx = self.connection.transaction()?;
            let put = "INSERT INTO seed_state.progress (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value";
            if first_page {
                tx.execute(put, params![SEED_PAGE1, seed.page1.as_deref().unwrap_or_default()])?;
            }
            tx.execute(put, params![SEED_COMMITTED, seed.committed as i64])?;
            tx.commit()?;
        }
        Ok(())
    }

    /// The database, new, opened again empty with the seed's page size: the page
    /// size of a database that has pages cannot change (an encrypted one not even
    /// with VACUUM). Its client id goes with it: `seed_finish` makes another.
    fn recreate_empty(&mut self, page_size: usize) -> Result<()> {
        // the connection holds the files: replace it before removing the database
        let closed = std::mem::replace(&mut self.connection, Box::pin(rusqlite::Connection::open_in_memory()?));
        drop(closed);
        if let Some(pool) = &self.pool {
            pool_remove(pool, &self.db_path)?;
        }
        let conn = open_connection(&self.db_path, self.encryption_key.as_deref())?;
        conn.execute_batch(&format!("PRAGMA page_size = {page_size}"))?;
        self.connection = Box::pin(conn);
        self.attach_seed_state()
    }

    /// The seed state file, encrypted like the database. The key is given: an
    /// ATTACH without KEY does not take the key of a main database still empty.
    fn attach_seed_state(&self) -> Result<()> {
        let key = self.encryption_key.as_deref().unwrap_or("");
        self.connection.execute(
            "ATTACH ? AS seed_state KEY ?",
            (seed_state_path(&self.db_path), key),
        )?;
        Ok(())
    }

    /// Seed: writes page 1 once every other page is there, truncates the database
    /// to the file's size, and opens it again (the connection keeps the schema it
    /// read before). The database is then the seed, with sync-sqlite's own tables
    /// and a new client id.
    ///
    /// The pull then goes on from `version` (an incremental pull) or `cursor` (a
    /// paged pull), what the file holds.
    #[wasm_bindgen]
    pub fn seed_finish(&mut self, version: Option<String>, cursor: Option<String>) -> Result<()> {
        let seed = self.seed.take().ok_or_else(no_seed)?;
        let Some(page1) = &seed.page1 else {
            self.seed = Some(seed);
            return Err(WasmError::Other(String::from("seed incomplete: no page 1")));
        };
        let page_size = page1.len() as u64;
        // the database size in pages, from the header (bytes 28..32)
        let pages = u32::from_be_bytes([page1[28], page1[29], page1[30], page1[31]]) as u64;
        let expected = pages * page_size;
        let received = seed.committed + seed.pending.len() as u64;
        if received != expected {
            self.seed = Some(seed);
            return Err(WasmError::Other(format!(
                "seed incomplete: {received} of {expected} bytes"
            )));
        }
        let tx = self.connection.transaction()?;
        tx.execute("INSERT INTO sqlite_dbpage(pgno, data, schema) VALUES (1, ?, 'main')", (page1,))?;
        tx.execute(
            "INSERT INTO sqlite_dbpage(pgno, data, schema) VALUES (?, NULL, 'main')",
            (pages as i64 + 1,),
        )?;
        tx.commit()?;

        // A new connection reads the new schema. sync-sqlite's own tables are
        // made new (a file read from a client holds that client's), with where
        // the pull goes on, then the seed state goes. A crash before it is gone
        // finishes again: page 1 and the truncation drop what came after them.
        let conn = open_connection(&self.db_path, self.encryption_key.as_deref())?;
        self.connection = Box::pin(conn);
        let tx = self.connection.transaction()?;
        tx.execute_batch("DROP TABLE IF EXISTS config; DROP TABLE IF EXISTS pending_mutations;")?;
        let client_id = init_own_tables(&tx)?;
        let put = "INSERT INTO config (key, value) VALUES (?, ?)";
        if let Some(version) = &version {
            tx.execute(put, (VERSION, version))?;
        }
        if let Some(cursor) = &cursor {
            tx.execute(put, (PULL_CURSOR, cursor))?;
            tx.execute(put, (BOOTSTRAPPING, 1))?;
        }
        tx.commit()?;
        if let Some(pool) = &self.pool {
            pool_remove(pool, &seed_state_path(&self.db_path))?;
        }
        self.client_id = client_id;
        self.version = version;
        self.cursor = cursor;
        Ok(())
    }

    /// The bytes the main database reserves per page: what its cipher needs (32
    /// for ChaCha20), 0 when it is not encrypted.
    fn main_reserved_bytes(&self) -> rusqlite::Result<u8> {
        let header: Vec<u8> = self.connection.query_one(
            "SELECT data FROM sqlite_dbpage('main') WHERE pgno = 1",
            (),
            |row| row.get(0),
        )?;
        Ok(header[20])
    }


    #[wasm_bindgen]
    pub fn exec_migration(&mut self, batch: &str, user_version: u32) -> Result<()> {
        let tx = self.connection.transaction()?;
        tx.execute_batch(batch)?;
        tx.pragma_update(None, "user_version", user_version)?;
        tx.commit()?;
        Ok(())
    }

    #[wasm_bindgen]
    pub fn push_request(&self) -> Result<JsPushRequest> {
        let mut stmt = self
            .connection
            .prepare_cached("SELECT id, name, json(args) FROM pending_mutations ORDER BY id")?;

        let mutations = stmt
            .query_map((), |row| {
                let args = row.get_ref(2)?.as_str_or_null()?;
                let value = match args {
                    Some(args) => {
                        let value = serde_json::from_str(args).map_err(|e| {
                            rusqlite::Error::InvalidColumnType(
                                1,
                                e.to_string(),
                                rusqlite::types::Type::Text,
                            )
                        })?;
                        Some(value)
                    }
                    None => None,
                };
                Ok(LocalMutation {
                    id: row.get::<_, i64>(0)? as usize,
                    name: row.get(1)?,
                    args: value,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        let request = PushRequest {
            client_id: self.client_id.clone(),
            mutations,
        };
        let serializer = serde_wasm_bindgen::Serializer::new()
            .serialize_maps_as_objects(true)
            .serialize_missing_as_null(true);
        let js_request = request.serialize(&serializer)?;

        Ok(JsPushRequest { obj: js_request })
    }

    #[wasm_bindgen]
    pub fn begin_pull(&mut self) -> Result<JsPullRequest> {
        let serializer = serde_wasm_bindgen::Serializer::new()
            .serialize_maps_as_objects(true)
            .serialize_missing_as_null(true);
        let request = PullRequest {
            version: self.version.clone(),
            client_id: self.client_id.clone(),
            cursor: self.cursor.clone(),
        };

        let js_req = request.serialize(&serializer)?;
        Ok(js_req.into())
    }

    /// Pulls can run concurrently (several tabs, or several syncs of the same tab), so their
    /// responses may arrive out of order. A response answering a request made on a state
    /// that has moved since (another version or cursor) is stale and ignored: nothing is
    /// done and `None` is returned, the caller must not call `end_rebasing`. Versions are
    /// opaque, never compared: the next pull gets what an ignored response held.
    ///
    /// A response with a `cursor` is one page of a partial pull: its rows are applied but
    /// `version` is kept, the cursor is stored to resume from it. Acknowledged
    /// mutations are only purged by a pull that is not part of a partial pull: a page may
    /// hold a row older than a mutation the server has already applied.
    #[wasm_bindgen]
    pub fn start_rebasing(
        &mut self,
        request: JsPullRequest,
        response: JsPullResponse,
    ) -> Result<Option<JsLocalMutations>> {
        let request: PullRequestEcho = serde_wasm_bindgen::from_value(request.into())?;
        let response: PullResponse = serde_wasm_bindgen::from_value(response.into())?;
        if request.version != self.version || request.cursor != self.cursor {
            return Ok(None);
        }

        self.connection.prepare_cached("BEGIN")?.execute(())?;
        let mutations = self
            .rebase_on(&request.cursor, response)
            .map_err(|e| RollbackErr {
                reason: e.to_string(),
                conn: &self.connection,
            })?;

        let response: Vec<_> = mutations
            .into_iter()
            .map(|m| LocalMutation {
                id: m.id,
                name: m.name,
                args: m.args,
            })
            .collect();
        let serializer = serde_wasm_bindgen::Serializer::new()
            .serialize_maps_as_objects(true)
            .serialize_missing_as_null(true);
        let response = response.serialize(&serializer).map_err(|e| RollbackErr {
            reason: e.to_string(),
            conn: &self.connection,
        })?;

        Ok(Some(response.into()))
    }

    /// Reverts the pending mutations and writes the response, in the open transaction.
    /// Returns the mutations to replay.
    fn rebase_on(&self, cursor: &Option<String>, response: PullResponse) -> Result<Vec<Mutation>> {
        use rusqlite::types::Value;

        // a page may hold a row before the row it references
        self.connection
            .execute("PRAGMA defer_foreign_keys = ON", ())?;

        let PullResponse::Changes {
            version,
            last_mutation_id,
            mutations: changes,
            cursor: next_cursor,
            progress,
        } = response
        else {
            // no purge: the pending mutations are replayed on the empty tables
            let mutations = self.revert_changesets(0)?;
            self.clear_replicated_tables()?;
            self.config_set(VERSION, None)?;
            self.config_set(PULL_CURSOR, None)?;
            self.config_set(PULL_PROGRESS, None)?;
            self.config_set(BOOTSTRAPPING, None)?;
            return Ok(mutations);
        };

        let purge = cursor.is_none() && next_cursor.is_none();
        let last_mutation_id = if purge { last_mutation_id } else { 0 };
        let mutations = self.revert_changesets(last_mutation_id)?;

        self.record_synced_tables(&changes)?;
        self.apply_server_state(changes)?;

        match next_cursor {
            Some(next_cursor) => {
                self.config_set(PULL_CURSOR, Some(Value::Text(next_cursor)))?;
                self.config_set(BOOTSTRAPPING, Some(Value::Integer(1)))?;
            }
            None => {
                self.config_set(PULL_CURSOR, None)?;
                self.config_set(VERSION, Some(Value::Text(version)))?;
            }
        }

        if purge {
            self.config_set(PULL_PROGRESS, None)?;
            self.config_set(BOOTSTRAPPING, None)?;
            let mut stmt = self
                .connection
                .prepare_cached("DELETE FROM pending_mutations WHERE id <= ?")?;
            stmt.execute((last_mutation_id as i64,))?;
        } else if let Some(progress) = progress {
            let progress =
                serde_json::to_string(&progress).map_err(|e| WasmError::Serde(e.to_string()))?;
            self.config_set(PULL_PROGRESS, Some(Value::Text(progress)))?;
        }

        Ok(mutations)
    }

    fn synced_tables(&self) -> Result<std::collections::BTreeSet<String>> {
        match Self::config_get::<String>(&self.connection, SYNCED_TABLES)? {
            Some(json) => serde_json::from_str(&json).map_err(|e| WasmError::Serde(e.to_string())),
            None => Ok(Default::default()),
        }
    }

    fn record_synced_tables(&self, mutations: &[TableMutation]) -> Result<()> {
        let mut tables = self.synced_tables()?;
        let before = tables.len();
        tables.extend(mutations.iter().map(|m| m.table.clone()));
        if tables.len() != before {
            let json =
                serde_json::to_string(&tables).map_err(|e| WasmError::Serde(e.to_string()))?;
            self.config_set(SYNCED_TABLES, Some(rusqlite::types::Value::Text(json)))?;
        }
        Ok(())
    }

    /// Empties the tables the server has written to. Local-only tables are kept.
    fn clear_replicated_tables(&self) -> Result<()> {
        let mut sql = String::new();
        for table in self.synced_tables()? {
            sql.clear();
            sql.push_str("DELETE FROM ");
            Self::push_ident(&mut sql, &table);
            self.connection.execute(&sql, ())?;
        }
        Ok(())
    }

    #[wasm_bindgen]
    pub fn end_rebasing(&mut self) -> Result<()> {
        self.connection.execute("COMMIT", ())?;
        let (version, cursor) = Self::read_pull_state(&self.connection)?;
        self.version = version;
        self.cursor = cursor;
        Ok(())
    }

    #[wasm_bindgen]
    pub fn sync_state(&self) -> Result<JsSyncState> {
        let is_bootstrapping = self.cursor.is_some()
            || Self::config_get::<i64>(&self.connection, BOOTSTRAPPING)?.is_some();
        let progress = match Self::config_get::<String>(&self.connection, PULL_PROGRESS)? {
            Some(p) => Some(serde_json::from_str(&p).map_err(|e| WasmError::Serde(e.to_string()))?),
            None => None,
        };
        let serializer = serde_wasm_bindgen::Serializer::new()
            .serialize_maps_as_objects(true)
            .serialize_missing_as_null(true);
        let state = SyncState {
            is_bootstrapping,
            progress,
        }
        .serialize(&serializer)?;
        Ok(state.into())
    }

    #[wasm_bindgen]
    pub fn start_mutate(&mut self) -> Result<()> {
        if matches!(self.push_state, PushState::InProgress { .. }) {
            return Err(WasmError::Other(String::from(
                "capture already in progress",
            )));
        }
        self.connection.execute("BEGIN", ())?;
        if let Err(e) = self.open_session() {
            let _ = self.connection.execute("ROLLBACK", ());
            return Err(e);
        }
        Ok(())
    }

    /// Starts recording the changes of a replayed mutation. No BEGIN: replays run
    /// inside the transaction opened by `start_rebasing`.
    #[wasm_bindgen]
    pub fn start_capture(&mut self) -> Result<()> {
        if matches!(self.push_state, PushState::InProgress { .. }) {
            return Err(WasmError::Other(String::from(
                "capture already in progress",
            )));
        }
        self.open_session()
    }

    /// Stores the changeset of a replayed mutation, computed on the new base, so the
    /// next rebase reverts what the replay actually did and not what the original
    /// run did on a base that no longer exists.
    #[wasm_bindgen]
    pub fn end_replay(&mut self, id: usize) -> Result<()> {
        let inverted_changeset = self.close_session()?;
        let mut stmt = self
            .connection
            .prepare_cached("UPDATE pending_mutations SET changeset = ? WHERE id = ?")?;
        stmt.execute(params![inverted_changeset, id as i64])?;
        Ok(())
    }

    /// Aborts the current mutation or rebase: frees the session if any and rolls back
    /// if a transaction is open. Safe to call in any state.
    #[wasm_bindgen]
    pub fn rollback(&mut self) -> Result<()> {
        drop(self.take_session());
        if !self.connection.is_autocommit() {
            self.connection.execute("ROLLBACK", ())?;
        }
        Ok(())
    }

    #[wasm_bindgen]
    pub fn begin(&self) -> Result<()> {
        self.connection.execute("BEGIN", ())?;
        Ok(())
    }

    #[wasm_bindgen]
    pub fn commit(&self) -> Result<()> {
        self.connection.execute("COMMIT", ())?;
        Ok(())
    }

    #[wasm_bindgen]
    pub fn end_mutate(&mut self, name: &str, args: Option<String>) -> Result<()> {
        let inverted_changeset = self.close_session()?;
        let mut stmt = self.connection.prepare_cached(
            "INSERT INTO pending_mutations (name, args, changeset) VALUES (?, jsonb(?), ?)",
        )?;
        stmt.execute(params![name, args, inverted_changeset])?;
        self.connection.execute("COMMIT", ())?;
        Ok(())
    }

    #[wasm_bindgen]
    pub fn export_db(&mut self) -> Result<Vec<u8>> {
        let data = self.connection.serialize("main")?;
        Ok(data.to_vec())
    }

    #[wasm_bindgen]
    pub fn rekey(&self, encryption_key: Option<String>) -> Result<()> {
        if self.pool.is_none() {
            return Err(WasmError::Other(String::from(
                "encryption is not supported for in-memory databases",
            )));
        }
        let key = encryption_key.unwrap_or_default();
        self.connection.pragma_update(None, "rekey", key)?;
        Ok(())
    }

    #[wasm_bindgen]
    pub fn list_databases(&self) -> Result<Vec<String>> {
        match &self.pool {
            None => Ok(vec![]),
            Some(p) => Ok(p.names()?),
        }
    }

    #[wasm_bindgen]
    pub fn delete_databases(&self, databases: Vec<String>) -> Result<()> {
        match &self.pool {
            None => Err(WasmError::Other(String::from("no sah pool"))),
            Some(p) => {
                for name in databases {
                    p.remove(&name)?;
                }
                Ok(())
            }
        }
    }

    fn open_session(&mut self) -> Result<()> {
        let mut session = Session::new(&self.connection)?;
        // Shadow tables (FTS5, R*Tree...) are written by their virtual table, itself
        // fed by triggers on real tables: replaying the real tables rebuilds them.
        let shadow_tables = self.shadow_tables()?;
        session.table_filter(Some(move |table: &str| !shadow_tables.contains(table)));
        session.attach::<&str>(None)?;

        // we can assume static lifetime because connection is held by the struct and pin
        // clippy warn but we extend the lifetime so the as is necessary
        #[allow(clippy::unnecessary_cast)]
        let session = Box::into_raw(Box::new(session)) as *mut Session<'static>;

        let session = NonNull::new(session).unwrap();
        self.push_state = PushState::InProgress { session };
        Ok(())
    }

    /// Takes the session out of `push_state` first, so an error later on can never
    /// leave a dangling pointer behind.
    fn take_session(&mut self) -> Option<Box<Session<'static>>> {
        match std::mem::replace(&mut self.push_state, PushState::Idle) {
            PushState::Idle => None,
            // session is valid since it has not moved and the connection is pinned so has not moved either
            PushState::InProgress { session } => Some(unsafe { Box::from_raw(session.as_ptr()) }),
        }
    }

    /// Ends the capture and returns the inverted changeset.
    fn close_session(&mut self) -> Result<Vec<u8>> {
        let mut session = self
            .take_session()
            .ok_or_else(|| WasmError::Other(String::from("not in mutation")))?;
        let mut changeset = vec![];
        session.changeset_strm(&mut changeset)?;
        drop(session);

        let mut inverted_changeset = Vec::with_capacity(changeset.len());
        let mut input = changeset.as_slice();
        invert_strm(&mut input, &mut inverted_changeset)?;
        Ok(inverted_changeset)
    }

    /// Tables owned by a virtual table of the main schema (`docs_fts_data`, `geo_node`...).
    fn shadow_tables(&self) -> rusqlite::Result<std::collections::HashSet<String>> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'shadow'",
        )?;
        let tables = stmt
            .query_map((), |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(tables)
    }

    fn revert_changesets(&self, last_mutation_id: usize) -> rusqlite::Result<Vec<Mutation>> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT id, name, json(args), changeset FROM pending_mutations ORDER by id DESC",
        )?;

        let mut changes: Vec<Mutation> = stmt
            .query_map((), |row| {
                let args = row.get_ref(2)?.as_str_or_null()?;
                let value = match args {
                    Some(args) => {
                        let value = serde_json::from_str(args).map_err(|e| {
                            rusqlite::Error::InvalidColumnType(
                                1,
                                e.to_string(),
                                rusqlite::types::Type::Text,
                            )
                        })?;
                        Some(value)
                    }
                    None => None,
                };

                Ok(Mutation {
                    id: row.get::<_, i64>(0)? as usize,
                    name: row.get(1)?,
                    args: value,
                    changeset: row.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;

        // changesets recorded before shadow tables were filtered out may still hold some
        let shadow_tables = std::sync::Arc::new(self.shadow_tables()?);
        for change in &changes {
            let mut slice: &[u8] = &change.changeset;
            let shadow_tables = shadow_tables.clone();
            self.connection.apply_strm(
                &mut slice,
                Some(move |table: &str| !shadow_tables.contains(table)),
                // https://sqlite.org/session.html#SQLITE_CHANGESET_ABORT
                |conflict_type, _| match conflict_type {
                    ConflictType::SQLITE_CHANGESET_DATA => ConflictAction::SQLITE_CHANGESET_REPLACE,
                    ConflictType::SQLITE_CHANGESET_NOTFOUND => {
                        ConflictAction::SQLITE_CHANGESET_OMIT
                    }
                    ConflictType::SQLITE_CHANGESET_CONFLICT => {
                        ConflictAction::SQLITE_CHANGESET_REPLACE
                    }
                    _ => ConflictAction::SQLITE_CHANGESET_ABORT,
                },
            )?;
        }

        changes.retain(|mutation| mutation.id > last_mutation_id);
        changes.reverse();
        Ok(changes)
    }

    fn apply_server_state(
        &self,
        mutations: Vec<TableMutation>,
    ) -> std::result::Result<(), rusqlite::Error> {
        let mut sql_string = String::with_capacity(256);
        for mutation in mutations {
            match mutation.op {
                MutationOp::Upsert => {
                    // Consecutive records with the same columns go in one multi-row
                    // statement. FTS5 writes a segment at the end of each statement
                    // that wrote to it (a trigger indexing the table): one statement
                    // per record costs one segment per record, ~10x slower.
                    let mut records = mutation.records.into_iter().peekable();
                    while let Some(first) = records.next() {
                        let columns: Vec<String> = first.keys().cloned().collect();
                        let max_rows = (MAX_PARAMS / columns.len().max(1)).max(1);
                        let mut batch = vec![first];
                        while batch.len() < max_rows {
                            match records.peek() {
                                Some(next) if next.keys().eq(columns.iter()) => {
                                    batch.extend(records.next());
                                }
                                _ => break,
                            }
                        }

                        sql_string.clear();
                        Self::write_upsert(
                            &mut sql_string,
                            &mutation.table,
                            &columns,
                            batch.len(),
                            &mutation.pks,
                        );
                        // the rows of a page share a few statements: full batches and
                        // the last one
                        let mut stmt = self.connection.prepare_cached(&sql_string)?;
                        stmt.execute(rusqlite::params_from_iter(
                            batch.into_iter().flat_map(|record| record.into_values()),
                        ))?;
                    }
                }
                MutationOp::Delete => {
                    let mut pks = mutation.pks;
                    for record in mutation.records {
                        sql_string.clear();
                        Self::write_delete(&mut sql_string, &mutation.table, &mut pks);

                        let mut stmt = self.connection.prepare_cached(&sql_string)?;
                        stmt.execute(rusqlite::params_from_iter(
                            record
                                .into_iter()
                                .filter(|(k, _)| pks.contains(k))
                                .map(|(_, v)| v),
                        ))?;
                    }
                }
            }
        }

        Ok(())
    }

    fn push_ident(out: &mut String, ident: &str) {
        out.push('"');
        for c in ident.chars() {
            if c == '"' {
                out.push('"');
            }
            out.push(c);
        }
        out.push('"');
    }

    /// `INSERT INTO table (columns) VALUES (?, …), … ON CONFLICT (pks) DO UPDATE …`,
    /// with `rows` rows of values, in the order of `columns`.
    fn write_upsert(
        sql: &mut String,
        table: &str,
        columns: &[String],
        rows: usize,
        pks: &[String],
    ) {
        sql.push_str("INSERT INTO ");
        Self::push_ident(sql, table);

        sql.push_str(" (");
        for (i, col) in columns.iter().enumerate() {
            if i > 0 {
                sql.push_str(", ");
            }
            Self::push_ident(sql, col);
        }

        sql.push_str(") VALUES ");
        for row in 0..rows {
            sql.push_str(if row > 0 { ", (" } else { "(" });
            for i in 0..columns.len() {
                if i > 0 {
                    sql.push_str(", ");
                }
                sql.push('?');
            }
            sql.push(')');
        }
        sql.push_str(" ON CONFLICT (");

        for (i, pk) in pks.iter().enumerate() {
            if i > 0 {
                sql.push_str(", ");
            }
            Self::push_ident(sql, pk);
        }
        sql.push(')');

        let mut first = true;
        for col in columns.iter().filter(|c| !pks.contains(c)) {
            sql.push_str(if first { " DO UPDATE SET " } else { ", " });
            first = false;
            Self::push_ident(sql, col);
            sql.push_str(" = EXCLUDED.");
            Self::push_ident(sql, col);
        }
        if first {
            sql.push_str(" DO NOTHING");
        }
    }

    fn write_delete(sql: &mut String, table: &str, pks: &mut [String]) {
        sql.push_str("DELETE FROM ");
        Self::push_ident(sql, table);
        pks.sort();
        sql.push_str(" WHERE ");
        if pks.len() == 1 {
            Self::push_ident(sql, &pks[0]);
        } else {
            sql.push('(');
            pks.iter().enumerate().for_each(|(i, key)| {
                Self::push_ident(sql, key);
                if i != pks.len() - 1 {
                    sql.push_str(", ");
                }
            });
            sql.push(')');
        }

        sql.push_str(" = ");
        if pks.len() == 1 {
            sql.push('?');
        } else {
            sql.push('(');
            pks.iter().enumerate().for_each(|(i, _)| {
                sql.push('?');
                if i != pks.len() - 1 {
                    sql.push_str(", ");
                }
            });
            sql.push(')');
        }
    }
}
