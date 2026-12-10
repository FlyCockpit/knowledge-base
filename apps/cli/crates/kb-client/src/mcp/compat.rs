//! Pure, fail-closed compatibility for remote success data. Inputs and the
//! envelope never pass through this relaxation.
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

use crate::schema::{self, SchemaViolation};

pub(crate) const TOOL_ADDITION_BYTES: usize = 8 * 1024;
pub(crate) const CATALOG_ADDITION_BYTES: usize = 64 * 1024;

fn incompatible() -> SchemaViolation {
    SchemaViolation {
        pointer: "#compat".into(),
        keyword: "output-compatibility",
        member: None,
        min: None,
        max: None,
    }
}
fn size(value: &Value) -> Result<usize, SchemaViolation> {
    serde_json::to_vec(value)
        .map(|bytes| bytes.len())
        .map_err(|_| incompatible())
}
fn name_safe(name: &str) -> bool {
    let mut chars = name.bytes();
    (1..=64).contains(&name.len()) && chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || c == b'_')
        // N4: these names belong to framing/federation, even in additions.
        && !["server", "servers", "schemaVersion", "data", "error"].contains(&name)
}
fn enum_safe(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        (1..=128).contains(&s.len())
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_.:+/-".contains(&c))
    })
}
fn distinct(values: &[Value]) -> bool {
    let mut seen = HashSet::new();
    values
        .iter()
        .all(|v| v.as_str().is_some_and(|v| seen.insert(v)))
}
fn string_set(value: &Value) -> Result<&[Value], SchemaViolation> {
    let values = value.as_array().ok_or_else(incompatible)?;
    if !distinct(values) {
        return Err(incompatible());
    }
    Ok(values)
}
fn required(node: &Value) -> Result<&[Value], SchemaViolation> {
    node.get("required")
        .map(string_set)
        .transpose()
        .map(|v| v.unwrap_or(&[]))
}
fn members(values: &[Value]) -> HashSet<&str> {
    values.iter().filter_map(Value::as_str).collect()
}
fn same_set(a: &[Value], b: &[Value]) -> bool {
    a.len() == b.len() && members(a) == members(b)
}

/// I3/N2–N5: only bounded optional fields and monotonic output enum changes.
pub fn output_compatible(pinned: &Value, server: &Value) -> Result<(), SchemaViolation> {
    addition_bytes(pinned, server).map(|_| ())
}
pub(crate) fn addition_bytes(pinned: &Value, server: &Value) -> Result<usize, SchemaViolation> {
    // R1-a: pre-cap encoded growth before any walk; count additions separately
    // so removals never buy budget. The catalog sums this same counter.
    if size(server)? > size(pinned)?.saturating_add(TOOL_ADDITION_BYTES) {
        return Err(incompatible());
    }
    let mut added = 0;
    compare(pinned, server, &mut added)?;
    schema::audit_schema(server)?;
    if added > TOOL_ADDITION_BYTES {
        return Err(incompatible());
    }
    Ok(added)
}
fn compare(pinned: &Value, server: &Value, added: &mut usize) -> Result<(), SchemaViolation> {
    let (Some(p), Some(s)) = (pinned.as_object(), server.as_object()) else {
        return if pinned == server {
            Ok(())
        } else {
            Err(incompatible())
        };
    };
    // I3: keyword sets stay exact, including presence of required/enum.
    if p.len() != s.len() || !p.keys().all(|k| s.contains_key(k)) {
        return Err(incompatible());
    }
    for (key, old) in p {
        let new = &s[key];
        match key.as_str() {
            "properties" => {
                let (p_props, s_props) = (
                    old.as_object().ok_or_else(incompatible)?,
                    new.as_object().ok_or_else(incompatible)?,
                );
                let (p_req, s_req) = (required(pinned)?, required(server)?);
                for (name, child) in p_props {
                    match s_props.get(name) {
                        Some(other) => compare(child, other, added)?,
                        // R1-c: removing a declaration on an open map widens its type.
                        None if !p_req.contains(&Value::from(name.clone()))
                            && pinned.get("additionalProperties") == Some(&Value::Bool(false))
                            && server.get("additionalProperties") == Some(&Value::Bool(false)) => {}
                        None => return Err(incompatible()),
                    }
                }
                for (name, child) in s_props {
                    if p_props.contains_key(name) {
                        continue;
                    }
                    // N4: new properties are meaningful only on closed objects.
                    if pinned.get("additionalProperties") != Some(&Value::Bool(false))
                        || server.get("additionalProperties") != Some(&Value::Bool(false))
                        || s_req.contains(&Value::from(name.clone()))
                        || !name_safe(name)
                    {
                        return Err(incompatible());
                    }
                    audit_addition(child)?;
                    *added += size(&serde_json::json!({name:child}))? + 1;
                }
            }
            "required" => {
                if !same_set(string_set(old)?, string_set(new)?) {
                    return Err(incompatible());
                }
            }
            "enum"
                if old
                    .as_array()
                    .is_some_and(|a| a.iter().all(Value::is_string)) =>
            {
                let (p_enum, s_enum) = (string_set(old)?, string_set(new)?);
                // N2: values may be added OR absent, never replaced at one node.
                let (p_set, s_set) = (members(p_enum), members(s_enum));
                if p_enum.is_empty()
                    || s_enum.is_empty()
                    || !(p_set.is_subset(&s_set) || s_set.is_subset(&p_set))
                {
                    return Err(incompatible());
                }
                for value in s_enum
                    .iter()
                    .filter(|v| !p_set.contains(v.as_str().unwrap_or_default()))
                {
                    if !enum_safe(value) {
                        return Err(incompatible());
                    }
                    *added += size(value)? + 1;
                }
            }
            "items" => compare(old, new, added)?,
            "anyOf" | "oneOf" | "allOf" => {
                let (a, b) = (
                    old.as_array().ok_or_else(incompatible)?,
                    new.as_array().ok_or_else(incompatible)?,
                );
                if a.len() != b.len() {
                    return Err(incompatible());
                }
                for (a, b) in a.iter().zip(b) {
                    compare(a, b, added)?;
                }
            }
            // N3: exact Value equality preserves integer-bound representation.
            // I3: negative/conditional/propertyNames/additionalProperties are opaque.
            _ if old != new => return Err(incompatible()),
            _ => {}
        }
    }
    Ok(())
}

/// N5: additions use a small, typed subset; every value kind is bounded.
pub fn audit_addition(node: &Value) -> Result<(), SchemaViolation> {
    fn walk(node: &Value, depth: usize, nodes: &mut usize) -> Result<(), SchemaViolation> {
        *nodes += 1;
        if depth > 6 || *nodes > 64 {
            return Err(incompatible());
        }
        let object = node.as_object().ok_or_else(incompatible)?;
        let kinds: Vec<&str> = match object.get("type") {
            Some(Value::String(s)) => vec![s],
            Some(Value::Array(a)) if !a.is_empty() && distinct(a) => a
                .iter()
                .map(|v| v.as_str().ok_or_else(incompatible))
                .collect::<Result<_, _>>()?,
            None if object.contains_key("anyOf") || object.contains_key("enum") => vec![],
            _ => return Err(incompatible()),
        };
        if !kinds.iter().all(|k| {
            [
                "string", "integer", "number", "boolean", "null", "object", "array",
            ]
            .contains(k)
        }) {
            return Err(incompatible());
        }
        for (key, value) in object {
            match key.as_str() {
                "type" => {}
                "properties" => {
                    for (name, child) in value.as_object().ok_or_else(incompatible)? {
                        if !name_safe(name) {
                            return Err(incompatible());
                        }
                        walk(child, depth + 1, nodes)?;
                    }
                }
                "required" => {
                    for name in string_set(value)? {
                        let name = name.as_str().ok_or_else(incompatible)?;
                        if !name_safe(name)
                            || node.get("properties").and_then(|p| p.get(name)).is_none()
                        {
                            return Err(incompatible());
                        }
                    }
                }
                "additionalProperties" if value == &Value::Bool(false) => {}
                "items" => walk(value, depth + 1, nodes)?,
                "enum" => {
                    let values = string_set(value)?;
                    if values.is_empty() || !values.iter().all(enum_safe) {
                        return Err(incompatible());
                    }
                }
                "anyOf" => {
                    let branches = value.as_array().ok_or_else(incompatible)?;
                    if branches.is_empty() || branches.len() > 4 {
                        return Err(incompatible());
                    }
                    for branch in branches {
                        walk(branch, depth + 1, nodes)?;
                    }
                }
                // R1-b: bounds must be exact in the evaluator, including on 32-bit.
                "minLength" | "maxLength" | "minItems" | "maxItems"
                    if value.as_u64().is_some_and(|n| n <= 8_388_608) => {}
                "minimum" | "maximum"
                    if value
                        .as_i64()
                        .is_some_and(|n| n.unsigned_abs() <= 9_007_199_254_740_991) => {}
                // The existing audit owns the complete pattern allowlist.
                "pattern" => schema::audit_schema(&serde_json::json!({"pattern":value}))?,
                _ => return Err(incompatible()),
            }
        }
        if (kinds.contains(&"string")
            && !object.contains_key("maxLength")
            && !object.contains_key("enum"))
            || (kinds.contains(&"array")
                && (!object.contains_key("maxItems") || !object.contains_key("items")))
            || (kinds.contains(&"object")
                && node.get("additionalProperties") != Some(&Value::Bool(false)))
        {
            return Err(incompatible());
        }
        Ok(())
    }
    walk(node, 1, &mut 0)
}

/// N6: pointwise union of two admitted schemas, without accumulating anyOf.
pub fn join(pinned: &Value, left: &Value, right: &Value) -> Result<Value, SchemaViolation> {
    let mut joined = Join::new(left.clone());
    joined.add(pinned, right)?;
    Ok(joined.finish())
}

/// R1-d: one accumulator per tool. Preflight touches only the incoming schema;
/// failed additions make no changes. Enum indexes persist across all servers,
/// so membership work is linear in supplied enum values, not the growing union.
pub(crate) struct Join {
    value: Value,
    enums: HashMap<Vec<String>, HashSet<String>>,
}
impl Join {
    pub(crate) fn new(value: Value) -> Self {
        Self {
            value,
            enums: HashMap::new(),
        }
    }
    pub(crate) fn add(&mut self, pinned: &Value, right: &Value) -> Result<(), SchemaViolation> {
        fn preflight(p: &Value, l: &Value, r: &Value) -> Result<(), SchemaViolation> {
            let (Some(p), Some(l), Some(r)) = (p.as_object(), l.as_object(), r.as_object()) else {
                return if l == r { Ok(()) } else { Err(incompatible()) };
            };
            if p.len() != r.len()
                || l.len() != r.len()
                || !r.keys().all(|k| p.contains_key(k) && l.contains_key(k))
            {
                return Err(incompatible());
            }
            for (key, b) in r {
                let a = &l[key];
                match key.as_str() {
                    "properties" => {
                        let a = a.as_object().ok_or_else(incompatible)?;
                        for (name, child) in b.as_object().ok_or_else(incompatible)? {
                            if let Some(other) = a.get(name) {
                                match p[key].get(name) {
                                    Some(base) => preflight(base, other, child)?,
                                    None if other == child => {}
                                    None => return Err(incompatible()),
                                }
                            }
                        }
                    }
                    "enum" if a != b => {
                        a.as_array().ok_or_else(incompatible)?;
                        string_set(b)?;
                    }
                    "items" => preflight(&p[key], a, b)?,
                    "anyOf" | "oneOf" | "allOf" => {
                        let (a, b, base) = (
                            a.as_array().ok_or_else(incompatible)?,
                            b.as_array().ok_or_else(incompatible)?,
                            p[key].as_array().ok_or_else(incompatible)?,
                        );
                        if a.len() != b.len() || a.len() != base.len() {
                            return Err(incompatible());
                        }
                        for ((a, b), p) in a.iter().zip(b).zip(base) {
                            preflight(p, a, b)?;
                        }
                    }
                    "required" if same_set(string_set(a)?, string_set(b)?) => {}
                    _ if a == b => {}
                    _ => return Err(incompatible()),
                }
            }
            Ok(())
        }
        fn merge(
            p: &Value,
            l: &mut Value,
            r: &Value,
            path: &mut Vec<String>,
            enums: &mut HashMap<Vec<String>, HashSet<String>>,
        ) {
            let (Some(p), Some(l), Some(r)) = (p.as_object(), l.as_object_mut(), r.as_object())
            else {
                return;
            };
            for (key, b) in r {
                path.push(key.clone());
                let a = &mut l[key];
                match key.as_str() {
                    "properties" => {
                        let props = a.as_object_mut().expect("preflight properties");
                        for (name, child) in b.as_object().expect("preflight properties") {
                            path.push(name.clone());
                            if let Some(other) = props.get_mut(name) {
                                if let Some(base) = p[key].get(name) {
                                    merge(base, other, child, path, enums);
                                }
                            } else {
                                props.insert(name.clone(), child.clone());
                            }
                            path.pop();
                        }
                    }
                    "enum"
                        if b.as_array()
                            .is_some_and(|values| values.iter().all(Value::is_string)) =>
                    {
                        let values = a.as_array_mut().expect("preflight enum");
                        let seen = enums.entry(path.clone()).or_insert_with(|| {
                            values
                                .iter()
                                .filter_map(Value::as_str)
                                .map(str::to_owned)
                                .collect()
                        });
                        for value in b.as_array().expect("preflight enum") {
                            if seen.insert(value.as_str().expect("preflight string").to_owned()) {
                                values.push(value.clone());
                            }
                        }
                    }
                    "items" => merge(&p[key], a, b, path, enums),
                    "anyOf" | "oneOf" | "allOf" => {
                        for (i, ((a, b), p)) in a
                            .as_array_mut()
                            .expect("preflight branches")
                            .iter_mut()
                            .zip(b.as_array().expect("preflight branches"))
                            .zip(p[key].as_array().expect("preflight branches"))
                            .enumerate()
                        {
                            path.push(i.to_string());
                            merge(p, a, b, path, enums);
                            path.pop();
                        }
                    }
                    _ => {}
                }
                path.pop();
            }
        }
        preflight(pinned, &self.value, right)?;
        merge(
            pinned,
            &mut self.value,
            right,
            &mut Vec::new(),
            &mut self.enums,
        );
        Ok(())
    }
    pub(crate) fn finish(self) -> Value {
        self.value
    }
}

/// I6/N7: drop only undeclared members of pinned closed objects. Enum
/// values remain untouched so typed decoding can refuse unknown variants.
/// R1-e: prefer a branch already accepting the value before dropping members.
pub fn project(pinned: &Value, value: &Value) -> Value {
    let mut result = value.clone();
    if let Some(branches) = pinned
        .get("anyOf")
        .or_else(|| pinned.get("oneOf"))
        .and_then(Value::as_array)
        && let Some(candidate) = branches
            .iter()
            .find(|schema| schema::conforms(schema, value))
            .map(|schema| project(schema, value))
            .or_else(|| {
                branches.iter().find_map(|schema| {
                    let candidate = project(schema, value);
                    schema::conforms(schema, &candidate).then_some(candidate)
                })
            })
    {
        result = candidate;
    }
    if let Some(branches) = pinned.get("allOf").and_then(Value::as_array) {
        for branch in branches {
            result = project(branch, &result);
        }
    }
    match &mut result {
        Value::Object(object) => {
            let empty = Map::new();
            let props = pinned
                .get("properties")
                .and_then(Value::as_object)
                .unwrap_or(&empty);
            if pinned.get("additionalProperties") == Some(&Value::Bool(false)) {
                object.retain(|k, _| props.contains_key(k));
            }
            for (name, child) in object {
                if let Some(schema) = props.get(name) {
                    *child = project(schema, child);
                }
            }
        }
        Value::Array(items) => {
            if let Some(schema) = pinned.get("items") {
                for item in items {
                    *item = project(schema, item);
                }
            }
        }
        _ => {}
    }
    result
}

/// Test fixture with an exactly charged enum extension, independent of wire
/// growth and the admission counter (each encoded string plus one separator).
#[cfg(test)]
pub(crate) fn extend_enum(schema: &mut Value, bytes: usize) -> bool {
    if let Some(values) = schema.get_mut("enum").and_then(Value::as_array_mut)
        && values.iter().all(Value::is_string)
    {
        let count = bytes.div_ceil(131);
        for i in 0..count {
            let charge = bytes / count + usize::from(i < bytes % count);
            let prefix = format!("{i:x}");
            assert!(charge >= prefix.len() + 3);
            let value = Value::from(format!("{prefix}{}", "z".repeat(charge - 3 - prefix.len())));
            assert!(!values.contains(&value));
            values.push(value);
        }
        return true;
    }
    match schema {
        Value::Object(map) => map.values_mut().any(|v| extend_enum(v, bytes)),
        Value::Array(a) => a.iter_mut().any(|v| extend_enum(v, bytes)),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn pinned() -> Value {
        json!({"type":"object","additionalProperties":false,"required":["id"],"properties":{
            "id":{"type":"string","maxLength":1024},"optional":{"type":"boolean"},
            "status":{"type":"string","enum":["A","B"]}
        }})
    }
    fn added(name: &str, schema: Value) -> Value {
        let mut p = pinned();
        p["properties"][name] = schema;
        p
    }
    fn check(server: &Value, accepted: bool) {
        assert_eq!(
            output_compatible(&pinned(), server).is_ok(),
            accepted,
            "{server}"
        );
    }
    #[test]
    fn i3_optional_additions_and_required_changes() {
        check(
            &added("extra", json!({"type":"string","maxLength":8})),
            true,
        );
        let mut s = added("extra", json!({"type":"boolean"}));
        s["required"].as_array_mut().unwrap().push(json!("extra"));
        check(&s, false);
        let mut s = pinned();
        s["properties"].as_object_mut().unwrap().remove("optional");
        check(&s, true);
        s["properties"].as_object_mut().unwrap().remove("id");
        check(&s, false);
        let mut s = pinned();
        s["required"] = json!([]);
        check(&s, false);
        let mut s = pinned();
        s["required"] = json!(["id", "id"]);
        check(&s, false);
        check(&pinned(), true);
    }
    #[test]
    fn i3_n3_existing_types_bounds_and_keywords_are_exact() {
        for (key, old, value) in [
            ("type", json!("string"), json!("number")),
            ("maxLength", json!(1024), json!(1023)),
            ("maxLength", json!(1024), json!(1024.0)),
            ("pattern", json!("^[0-9a-f]{40}$"), json!("^[0-9a-f]{64}$")),
            ("const", json!("x"), json!("y")),
        ] {
            let mut p = pinned();
            p["properties"]["id"][key] = old;
            let mut s = p.clone();
            s["properties"]["id"][key] = value;
            assert!(output_compatible(&p, &p).is_ok());
            assert!(output_compatible(&p, &s).is_err(), "{key}");
        }
        check(&pinned(), true);
    }
    #[test]
    fn i3_n2_enum_add_remove_only_never_replacement() {
        for (values, ok) in [
            (json!(["A", "B", "C:+/-"]), true),
            (json!(["A"]), true),
            (json!(["A", "C"]), false),
            (json!([]), false),
            (json!(["A", "B", "B"]), false),
            (json!(["A", "B", "unsafe value"]), false),
            (json!(["A", "B", "é"]), false),
            (json!(["A", "B", "c".repeat(129)]), false),
        ] {
            let mut s = pinned();
            s["properties"]["status"]["enum"] = values;
            check(&s, ok);
        }
        let p = json!({"enum":[1,2]});
        assert!(output_compatible(&p, &p).is_ok());
        assert!(output_compatible(&p, &json!({"enum":[1,2,3]})).is_err());
    }
    #[test]
    fn i3_enums_in_opaque_keywords_stay_exact() {
        for key in [
            "not",
            "if",
            "then",
            "else",
            "propertyNames",
            "additionalProperties",
        ] {
            let p = json!({key:{"enum":["A"]}});
            assert!(output_compatible(&p, &p).is_ok());
            assert!(
                output_compatible(&p, &json!({key:{"enum":["A","B"]}})).is_err(),
                "{key}"
            );
        }
    }
    #[test]
    fn i3_n4_closed_objects_and_reserved_names() {
        for closed in [false, true] {
            let mut p = pinned();
            p["additionalProperties"] = json!(!closed);
            let mut s = p.clone();
            s["properties"]["extra"] = json!({"type":"boolean"});
            assert_eq!(output_compatible(&p, &s).is_ok(), closed);
        }
        for name in [
            "server",
            "servers",
            "schemaVersion",
            "data",
            "error",
            "_hidden",
            "a/b",
            "a.b",
            "a b",
            "é",
            "1x",
            &"a".repeat(65),
        ] {
            check(&added(name, json!({"type":"boolean"})), false);
        }
        check(&added("Safe_1", json!({"type":"boolean"})), true);
    }
    #[test]
    fn i3_n5_additions_restricted_typed_and_bounded() {
        for schema in [
            json!({}),
            json!({"type":["boolean","boolean"]}),
            json!({"type":"array","maxItems":1}),
            json!({"type":"object","additionalProperties":false,"properties":{"server":{"type":"null"}}}),
            json!({"type":"mystery"}),
            json!({"type":[]}),
            json!({"type":true}),
            json!({"type":"string"}),
            json!({"type":"array","items":{"type":"boolean"}}),
            json!({"type":"object"}),
            json!({"type":"boolean","unknown":1}),
            json!({"type":"string","maxLength":8,"pattern":"^.*$"}),
            json!({"type":"string","maxLength":8.0}),
            json!({"type":"array","maxItems":-1,"items":{"type":"null"}}),
            json!({"type":"number","maximum":1.5}),
            json!({"type":"object","additionalProperties":true}),
            json!({"type":"object","additionalProperties":false,"properties":{"bad/name":{"type":"null"}}}),
            json!({"type":"object","additionalProperties":false,"required":["missing"]}),
            json!({"enum":["unsafe value"]}),
        ] {
            assert!(audit_addition(&schema).is_err(), "{schema}");
        }
        for schema in [
            json!({"type":["string","null"],"maxLength":1024}),
            json!({"type":"string","enum":["A"]}),
            json!({"type":"string","maxLength":40,"pattern":"^[0-9a-f]{40}$"}),
            json!({"type":"array","maxItems":3,"minItems":0,"items":{"type":"integer","minimum":0,"maximum":8}}),
            json!({"type":"object","additionalProperties":false,"properties":{"Child":{"type":"boolean"}},"required":["Child"]}),
        ] {
            assert!(audit_addition(&schema).is_ok(), "{schema}");
        }
    }
    #[test]
    fn i3_n5_depth_node_and_size_caps() {
        let mut child = json!({"type":"boolean"});
        for _ in 1..6 {
            child = json!({"type":"array","maxItems":1,"items":child});
        }
        assert!(audit_addition(&child).is_ok());
        child = json!({"type":"array","maxItems":1,"items":child});
        assert!(audit_addition(&child).is_err());
        let mut props = Map::new();
        for n in 0..63 {
            props.insert(format!("p{n}"), json!({"type":"boolean"}));
        }
        let mut schema = json!({"type":"object","additionalProperties":false,"properties":props});
        assert!(audit_addition(&schema).is_ok());
        schema["properties"]["last"] = json!({"type":"boolean"});
        assert!(audit_addition(&schema).is_err());
        let mut s = pinned();
        for n in 0..100 {
            s["properties"][format!("p{n}")] = json!({"type":"string","enum":["x".repeat(100)]});
        }
        check(&s, false);
        let mut small = pinned();
        small["properties"]["extra"] = json!({"type":"string","maxLength":8});
        check(&small, true);
        s["properties"]["huge"] =
            json!({"type":"string","enum":["x".repeat(CATALOG_ADDITION_BYTES)]});
        check(&s, false);
    }
    #[test]
    fn i3_n5_anyof_branch_count_and_pairwise_combinators() {
        for count in [0, 1, 4, 5] {
            let branches = vec![json!({"type":"boolean"}); count];
            assert_eq!(
                audit_addition(&json!({"anyOf":branches})).is_ok(),
                (1..=4).contains(&count)
            );
        }
        for key in ["anyOf", "oneOf", "allOf"] {
            let p = json!({key:[pinned()]});
            assert!(
                output_compatible(&p, &json!({key:[added("extra",json!({"type":"boolean"}))]}))
                    .is_ok()
            );
            assert!(output_compatible(&p, &json!({key:[pinned(),pinned()]})).is_err());
        }
        let p = json!({"type":"array","items":pinned()});
        assert!(
            output_compatible(
                &p,
                &json!({"type":"array","items":added("extra",json!({"type":"null"}))})
            )
            .is_ok()
        );
    }
    #[test]
    fn n6_pointwise_join_and_conflicting_added_names() {
        let a = added("extra", json!({"type":"boolean"}));
        let b = added("another", json!({"type":"integer"}));
        let joined = join(&pinned(), &a, &b).unwrap();
        assert!(joined["properties"].get("extra").is_some());
        assert!(joined["properties"].get("another").is_some());
        assert!(joined.get("anyOf").is_none());
        assert_eq!(join(&pinned(), &a, &a).unwrap(), a);
        // A malformed caller cannot index missing pinned keywords.
        assert!(
            join(
                &json!({}),
                &json!({"items":{"type":"boolean"}}),
                &json!({"items":{"type":"integer"}})
            )
            .is_err()
        );
        assert!(join(&pinned(), &a, &added("extra", json!({"type":"integer"}))).is_err());
        let mut a = pinned();
        a["properties"]["status"]["enum"] = json!(["A", "B", "C"]);
        let mut b = pinned();
        b["properties"]["status"]["enum"] = json!(["A", "B", "D"]);
        assert_eq!(
            join(&pinned(), &a, &b).unwrap()["properties"]["status"]["enum"],
            json!(["A", "B", "C", "D"])
        );
    }
    #[test]
    fn i6_n7_projection_drops_only_closed_object_additions() {
        let p = json!({"type":"object","additionalProperties":false,"properties":{
            "rows":{"type":"array","items":pinned()},"map":{"type":"object","additionalProperties":true},
            "nullable":{"anyOf":[pinned(),{"type":"null"}]}
        }});
        let data = json!({"rows":[{"id":"x","extra":true,"status":"FUTURE"}],"map":{"arbitrary":{"extra":true}},"nullable":{"id":"y","extra":true},"extra":true});
        assert_eq!(
            project(&p, &data),
            json!({"rows":[{"id":"x","status":"FUTURE"}],"map":{"arbitrary":{"extra":true}},"nullable":{"id":"y"}})
        );
        assert_eq!(
            project(&pinned(), &json!({"id":"x","optional":true,"status":"A"})),
            json!({"id":"x","optional":true,"status":"A"})
        );
    }
    #[test]
    fn r1a_tool_budget_enum_mixed_multiple_nodes_and_removals() {
        for mixed in [false, true] {
            for bytes in [
                TOOL_ADDITION_BYTES - 1,
                TOOL_ADDITION_BYTES,
                TOOL_ADDITION_BYTES + 1,
            ] {
                let p = pinned();
                let mut s = p.clone();
                let property_charge = if mixed {
                    s["properties"]["extra"] = json!({"type":"boolean"});
                    serde_json::to_vec(&json!({"extra":{"type":"boolean"}}))
                        .unwrap()
                        .len()
                        + 1
                } else {
                    0
                };
                let remaining = bytes - property_charge;
                // Separate enum nodes must share the same per-tool counter.
                s["properties"]["optional"] = json!({"type":"string","enum":["original"]});
                let mut p = p;
                p["properties"]["optional"] = s["properties"]["optional"].clone();
                assert!(extend_enum(&mut s["properties"]["status"], remaining / 2));
                assert!(extend_enum(
                    &mut s["properties"]["optional"],
                    remaining - remaining / 2
                ));
                assert_eq!(
                    addition_bytes(&p, &s).ok(),
                    (bytes <= TOOL_ADDITION_BYTES).then_some(bytes)
                );
                // Removing a large optional field cannot offset additions.
                p["properties"]["removed"] =
                    json!({"type":"string","maxLength":64,"description":"x".repeat(9000)});
                assert_eq!(addition_bytes(&p, &s).is_ok(), bytes <= TOOL_ADDITION_BYTES);
            }
        }
        // The independent pre-walk cap is 8 KiB, even before safe-name auditing.
        let mut s = pinned();
        s["properties"]["x".repeat(TOOL_ADDITION_BYTES)] = json!({"type":"null"});
        assert!(size(&s).unwrap() > size(&pinned()).unwrap() + TOOL_ADDITION_BYTES);
        check(&s, false);
    }
    #[test]
    fn r1b_added_numeric_and_length_domains() {
        for key in ["minimum", "maximum"] {
            for value in [-9_007_199_254_740_991_i64, 9_007_199_254_740_991] {
                assert!(audit_addition(&json!({"type":"integer",key:value})).is_ok());
            }
            for value in [
                -9_007_199_254_740_992_i64,
                9_007_199_254_740_992,
                i64::MIN,
                i64::MAX,
            ] {
                assert!(audit_addition(&json!({"type":"integer",key:value})).is_err());
            }
            assert!(audit_addition(&json!({"type":"integer",key:u64::MAX})).is_err());
        }
        for key in ["minLength", "maxLength", "minItems", "maxItems"] {
            for value in [0_u64, 8_388_608, 8_388_609, u64::MAX] {
                let schema = if key.ends_with("Length") {
                    json!({"type":"string","maxLength":8_388_608,key:value})
                } else {
                    json!({"type":"array","maxItems":8_388_608,"items":{"type":"null"},key:value})
                };
                assert_eq!(
                    audit_addition(&schema).is_ok(),
                    value <= 8_388_608,
                    "{key}: {value}"
                );
            }
        }
    }
    #[test]
    fn r1c_open_maps_cannot_remove_or_add_declared_properties() {
        for additional in [
            None,
            Some(json!(true)),
            Some(json!({})),
            Some(json!({"type":"string"})),
        ] {
            let mut p = pinned();
            if let Some(value) = additional {
                p["additionalProperties"] = value;
            } else {
                p.as_object_mut().unwrap().remove("additionalProperties");
            }
            assert!(output_compatible(&p, &p).is_ok());
            let mut s = p.clone();
            s["properties"].as_object_mut().unwrap().remove("optional");
            assert!(output_compatible(&p, &s).is_err());
            let mut s = p.clone();
            s["properties"]["extra"] = json!({"type":"boolean"});
            assert!(output_compatible(&p, &s).is_err());
            let value = json!({"optional":true,"arbitrary":"kept"});
            assert_eq!(project(&p, &value), value);
        }
    }
    #[test]
    fn r1e_projection_prefers_an_already_conforming_branch() {
        let small = json!({"type":"object","additionalProperties":false,"properties":{"id":{"type":"string"}}});
        let mut large = small.clone();
        large["properties"]["optional"] = json!({"type":"boolean"});
        let p = json!({"anyOf":[small,large]});
        let value = json!({"id":"x","optional":true});
        assert_eq!(project(&p, &value), value);
        assert_eq!(
            project(&p, &json!({"id":"x","unknown":true})),
            json!({"id":"x"})
        );
    }
    #[test]
    fn n6_older_missing_optional_newer_extending_and_nested_conflicts() {
        let mut p = pinned();
        p["properties"]["optional"] = pinned();
        let mut older = p.clone();
        older["properties"]
            .as_object_mut()
            .unwrap()
            .remove("optional");
        let mut newer = p.clone();
        newer["properties"]["optional"]["properties"]["extra"] = json!({"type":"boolean"});
        assert!(output_compatible(&p, &older).is_ok());
        assert!(output_compatible(&p, &newer).is_ok());
        for (a, b) in [(&older, &newer), (&newer, &older)] {
            assert_eq!(join(&p, a, b).unwrap(), newer);
        }
        let mut conflict = newer.clone();
        conflict["properties"]["optional"]["properties"]["extra"] = json!({"type":"integer"});
        assert!(output_compatible(&p, &conflict).is_ok());
        assert!(join(&p, &newer, &conflict).is_err());
        let mut joined = Join::new(newer.clone());
        assert!(joined.add(&p, &conflict).is_err());
        assert_eq!(joined.finish(), newer); // Failed joins are atomic.
    }
    #[test]
    fn n6_sixteen_large_disjoint_enum_additions_join_in_one_pass() {
        let p = json!({"enum":["original"]});
        let mut joined = Join::new(p.clone());
        let mut expected = vec![json!("original")];
        for server in 0..16 {
            let additions: Vec<Value> = (0..1000)
                .map(|n| json!(format!("{server:x}{n:03x}")))
                .collect();
            let mut s = p.clone();
            s["enum"].as_array_mut().unwrap().extend(additions.clone());
            assert_eq!(addition_bytes(&p, &s).unwrap(), 7000);
            joined.add(&p, &s).unwrap();
            expected.extend(additions);
        }
        // A persistent HashSet per enum path indexes each value once; there is
        // no accumulated-union scan or timing assertion in this stress check.
        assert_eq!(
            joined.enums.values().map(HashSet::len).sum::<usize>(),
            16001
        );
        assert_eq!(joined.finish()["enum"], json!(expected));
    }
}
