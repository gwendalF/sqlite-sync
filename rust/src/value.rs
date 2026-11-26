//! Values crossing the JS boundary: SQL parameters, result cells and the cells of the
//! rows a pull brings. Unlike `serde_json::Value`, they carry blobs.

use std::fmt;

use rusqlite::types::{ToSqlOutput, Value, ValueRef};
use serde::{
    de::{self, value::MapAccessDeserializer, value::SeqAccessDeserializer},
    Deserialize, Deserializer, Serialize, Serializer,
};

/// A cell of a SQL statement, in or out.
///
/// From JS: `null`/`undefined` → NULL, a boolean → 0/1, a number → INTEGER (a safe
/// integer) or REAL, a string → TEXT, a `Uint8Array` / `ArrayBuffer` → BLOB, any other
/// array or object → its JSON as TEXT. To JS: a BLOB is a `Uint8Array`.
///
/// JSON has no blobs: decoding a JSON transport into `Uint8Array` is the job of the JS
/// side (`decodeJson` in src/blob.ts), not of this type.
#[derive(Debug, Clone, PartialEq)]
pub struct SqlValue(pub Value);

impl SqlValue {
    pub fn into_inner(self) -> Value {
        self.0
    }

    pub fn from_ref(value: ValueRef<'_>) -> Self {
        SqlValue(match value {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(n) => Value::Integer(n),
            ValueRef::Real(f) => Value::Real(f),
            ValueRef::Text(s) => Value::Text(String::from_utf8_lossy(s).into_owned()),
            ValueRef::Blob(b) => Value::Blob(b.to_vec()),
        })
    }

    /// An array or an object: its JSON as TEXT.
    fn from_json(value: serde_json::Value) -> std::result::Result<Self, String> {
        serde_json::to_string(&value)
            .map(|s| SqlValue(Value::Text(s)))
            .map_err(|e| e.to_string())
    }
}

impl rusqlite::ToSql for SqlValue {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        self.0.to_sql()
    }
}

impl Serialize for SqlValue {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        match &self.0 {
            Value::Null => serializer.serialize_unit(),
            Value::Integer(n) => serializer.serialize_i64(*n),
            Value::Real(f) => serializer.serialize_f64(*f),
            Value::Text(s) => serializer.serialize_str(s),
            // a Uint8Array with serde_wasm_bindgen
            Value::Blob(b) => serializer.serialize_bytes(b),
        }
    }
}

impl<'de> Deserialize<'de> for SqlValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        deserializer.deserialize_any(SqlValueVisitor)
    }
}

struct SqlValueVisitor;

impl<'de> de::Visitor<'de> for SqlValueVisitor {
    type Value = SqlValue;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a SQL value: null, boolean, number, string, bytes, array or object")
    }

    fn visit_unit<E>(self) -> Result<SqlValue, E> {
        Ok(SqlValue(Value::Null))
    }

    fn visit_none<E>(self) -> Result<SqlValue, E> {
        Ok(SqlValue(Value::Null))
    }

    fn visit_some<D: Deserializer<'de>>(self, d: D) -> Result<SqlValue, D::Error> {
        SqlValue::deserialize(d)
    }

    fn visit_bool<E>(self, v: bool) -> Result<SqlValue, E> {
        Ok(SqlValue(Value::Integer(v as i64)))
    }

    fn visit_i64<E>(self, v: i64) -> Result<SqlValue, E> {
        Ok(SqlValue(Value::Integer(v)))
    }

    fn visit_u64<E>(self, v: u64) -> Result<SqlValue, E> {
        Ok(SqlValue(Value::Integer(v as i64)))
    }

    fn visit_f64<E>(self, v: f64) -> Result<SqlValue, E> {
        Ok(SqlValue(Value::Real(v)))
    }

    fn visit_str<E>(self, v: &str) -> Result<SqlValue, E> {
        Ok(SqlValue(Value::Text(v.to_owned())))
    }

    fn visit_string<E>(self, v: String) -> Result<SqlValue, E> {
        Ok(SqlValue(Value::Text(v)))
    }

    fn visit_bytes<E>(self, v: &[u8]) -> Result<SqlValue, E> {
        Ok(SqlValue(Value::Blob(v.to_vec())))
    }

    fn visit_byte_buf<E>(self, v: Vec<u8>) -> Result<SqlValue, E> {
        Ok(SqlValue(Value::Blob(v)))
    }

    fn visit_seq<A: de::SeqAccess<'de>>(self, seq: A) -> Result<SqlValue, A::Error> {
        let json = serde_json::Value::deserialize(SeqAccessDeserializer::new(seq))?;
        SqlValue::from_json(json).map_err(de::Error::custom)
    }

    fn visit_map<A: de::MapAccess<'de>>(self, map: A) -> Result<SqlValue, A::Error> {
        let json = serde_json::Value::deserialize(MapAccessDeserializer::new(map))?;
        SqlValue::from_json(json).map_err(de::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wasm_bindgen_test::wasm_bindgen_test;

    fn parse(json: &str) -> SqlValue {
        serde_json::from_str(json).unwrap()
    }

    #[wasm_bindgen_test]
    fn scalars() {
        assert_eq!(parse("null").0, Value::Null);
        assert_eq!(parse("true").0, Value::Integer(1));
        assert_eq!(parse("42").0, Value::Integer(42));
        assert_eq!(parse("1.5").0, Value::Real(1.5));
        assert_eq!(parse("\"a\"").0, Value::Text("a".into()));
    }

    #[wasm_bindgen_test]
    fn objects_and_arrays_are_json_text() {
        assert_eq!(parse(r#"{"a": 1}"#).0, Value::Text(r#"{"a":1}"#.into()));
        // no tag: the blob form of `encodeJson` is decoded in JS, here it is JSON text
        assert_eq!(
            parse(r#"{"$blob": "AA=="}"#).0,
            Value::Text(r#"{"$blob":"AA=="}"#.into())
        );
        assert_eq!(parse("[1,2]").0, Value::Text("[1,2]".into()));
    }
}
