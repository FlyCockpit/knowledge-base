//! Additive compatibility for remote tool schemas (success data and optional inputs).
use std::collections::HashSet;

use serde_json::Value;

use crate::schema::{self, SchemaViolation};

/// Where a server may narrow a pinned input schema with a KB-ID `enum`.
const NARROWABLE_KB_IDS: [&str; 2] = crate::mcp::scope::KB_ID_POINTERS;

/// Check the server's advertised input schema against the pinned input schema:
/// - Exact match (after stripping valid KB-ID `enum` narrowings on [`NARROWABLE_KB_IDS`]).
/// - Bidirectional optional property compatibility on closed object schemas
///   (`additionalProperties: false`): keeping `required` exact and every shared property
///   exact, a server may either omit optional top-level properties from `pinned` (older
///   server) OR add extra optional top-level properties not in `required` (newer server).
///   When optional properties differ, root `description` prose may differ (or be
///   added/omitted) as long as any present description is a string.
pub fn input_compatible(pinned: &Value, advertised: &Value) -> bool {
    let mut candidate = advertised.clone();
    for pointer in NARROWABLE_KB_IDS {
        let Some(pinned_node) = pinned.pointer(pointer) else {
            continue;
        };
        if pinned_node.get("enum").is_some() {
            continue;
        }
        let Some(Value::Object(node)) = candidate.pointer_mut(pointer) else {
            continue;
        };
        let Some(values) = node.remove("enum") else {
            continue;
        };
        let Value::Array(values) = values else {
            return false;
        };
        if values.is_empty()
            || !values
                .iter()
                .all(|value| crate::schema::conforms(pinned_node, value))
            || values
                .iter()
                .enumerate()
                .any(|(i, value)| values[..i].contains(value))
        {
            return false;
        }
    }
    if candidate == *pinned {
        return true;
    }
    let (Some(old), Some(new)) = (pinned.as_object(), candidate.as_object()) else {
        return false;
    };
    if old.get("type") != Some(&Value::String("object".into()))
        || old.get("additionalProperties") != Some(&Value::Bool(false))
        || new.get("type") != Some(&Value::String("object".into()))
        || new.get("additionalProperties") != Some(&Value::Bool(false))
    {
        return false;
    }
    let (Some(pinned_props), Some(server_props)) = (
        old.get("properties").and_then(Value::as_object),
        new.get("properties").and_then(Value::as_object),
    ) else {
        return false;
    };
    let required = match (old.get("required"), new.get("required")) {
        (None, None) => None,
        (Some(before), Some(after)) => {
            let Some(fields) = strings(before) else {
                return false;
            };
            if strings(after) != Some(fields.clone()) {
                return false;
            }
            Some(fields)
        }
        _ => return false,
    };
    if !server_props
        .iter()
        .all(|(name, prop)| match pinned_props.get(name) {
            Some(pinned_prop) => pinned_prop == prop,
            None => {
                prop.is_object()
                    && !required
                        .as_ref()
                        .is_some_and(|fields| fields.contains(name.as_str()))
            }
        })
    {
        return false;
    }
    if !pinned_props.keys().all(|name| {
        server_props.contains_key(name)
            || !required
                .as_ref()
                .is_some_and(|fields| fields.contains(name.as_str()))
    }) {
        return false;
    }
    let props_differ = pinned_props.len() != server_props.len()
        || pinned_props
            .keys()
            .any(|name| !server_props.contains_key(name));
    let key_ok = |key: &str| -> bool {
        match key {
            "properties" | "required" => true,
            "description" => {
                if props_differ {
                    old.get(key).is_none_or(Value::is_string)
                        && new.get(key).is_none_or(Value::is_string)
                } else {
                    old.get(key) == new.get(key)
                }
            }
            _ => old.get(key) == new.get(key),
        }
    };
    old.keys().all(|key| key_ok(key)) && new.keys().all(|key| key_ok(key))
}

/// Check the server's data schema against the pinned schema. The caller checks
/// the input schema and outer envelope separately.
pub fn output_compatible(pinned: &Value, server: &Value) -> Result<(), SchemaViolation> {
    schema::audit_schema(server)?;
    // Published output schemas are open at every level, and older servers
    // pinned closed ones: either boolean at either side must never decide
    // compatibility by itself (extra fields stay governed by `extends`).
    if extends(&open_booleans(pinned), &open_booleans(server)) {
        return Ok(());
    }
    Err(SchemaViolation {
        pointer: "#compat".into(),
        keyword: "output-compatibility",
        member: None,
        min: None,
        max: None,
    })
}

/// Replace every boolean `additionalProperties` with `true` throughout the
/// schema so closedness never decides compatibility; schema-valued
/// `additionalProperties` maps are compared verbatim by `extends`.
fn open_booleans(node: &Value) -> Value {
    match node {
        Value::Object(object) => Value::Object(
            object
                .iter()
                .map(|(key, value)| {
                    let opened = if key == "additionalProperties" && value.is_boolean() {
                        Value::Bool(true)
                    } else {
                        open_booleans(value)
                    };
                    (key.clone(), opened)
                })
                .collect(),
        ),
        Value::Array(values) => Value::Array(values.iter().map(open_booleans).collect()),
        other => other.clone(),
    }
}

fn strings(value: &Value) -> Option<HashSet<&str>> {
    let array = value.as_array()?;
    let set: HashSet<_> = array.iter().map(Value::as_str).collect::<Option<_>>()?;
    (set.len() == array.len()).then_some(set)
}

fn extends(pinned: &Value, server: &Value) -> bool {
    if pinned == server {
        return true;
    }
    let (Some(old), Some(new)) = (pinned.as_object(), server.as_object()) else {
        return false;
    };
    old.len() == new.len()
        && old.iter().all(|(key, before)| {
            let Some(after) = new.get(key) else {
                return false;
            };
            match key.as_str() {
                "properties" => {
                    let (Some(before), Some(after)) = (before.as_object(), after.as_object())
                    else {
                        return false;
                    };
                    let required = old.get("required").and_then(strings);
                    // Boolean closedness is canonicalized open on both sides, so
                    // a pinned property missing on the server (older server) and an
                    // added optional server property (newer server) are both
                    // additive. Shared properties
                    // must still extend recursively, and keyword drift on one is
                    // refused by the exact key comparison in [`extends`].
                    before.iter().all(|(name, child)| match after.get(name) {
                        Some(other) => extends(child, other),
                        None => !required
                            .as_ref()
                            .is_some_and(|fields| fields.contains(name.as_str())),
                    })
                }
                // A newer server may always send a field the pinned schema does not know;
                // the fields it does know keep their exact requiredness.
                "required" => strings(before)
                    .zip(strings(after))
                    .is_some_and(|(before, after)| {
                        let known = old.get("properties").and_then(Value::as_object);
                        before.is_subset(&after)
                            && after.difference(&before).all(|name| {
                                known.is_some_and(|properties| !properties.contains_key(*name))
                            })
                    }),
                "enum" => strings(before)
                    .zip(strings(after))
                    .is_some_and(|(before, after)| before.is_subset(&after)),
                "items" => extends(before, after),
                "anyOf" | "oneOf" | "allOf" => {
                    before
                        .as_array()
                        .zip(after.as_array())
                        .is_some_and(|(a, b)| {
                            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| extends(a, b))
                        })
                }
                _ => before == after,
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_optional_properties_and_enum_extensions_inside_items() {
        let pinned = json!({
            "type": "array", "items": {
                "type": "object", "additionalProperties": false,
                "properties": {"status": {"enum": ["ready"]}},
                "required": ["status"]
            }
        });
        let mut server = pinned.clone();
        server["items"]["properties"]["status"]["enum"] = json!(["ready", "queued"]);
        server["items"]["properties"]["hint"] = json!({"type": "string"});
        assert!(output_compatible(&pinned, &server).is_ok());
        assert!(output_compatible(&server, &pinned).is_err());

        server["items"]["required"] = json!(["status", "hint"]);
        assert!(output_compatible(&pinned, &server).is_ok());

        server["items"]["required"] = json!(["status"]);
        server["items"]["properties"]["hint"] = json!({"pattern": "^.*$"});
        assert!(output_compatible(&pinned, &server).is_err());

        server["items"]["properties"]["hint"] = json!({"type": "string", "maxLength": 1.0});
        assert!(output_compatible(&pinned, &server).is_err());

        server["items"]["properties"]["hint"] =
            json!({"type": "string", "x-kb-base64-canonical": {"minBytes": 2.0, "maxBytes": 8}});
        assert!(output_compatible(&pinned, &server).is_err());
    }

    #[test]
    fn existing_constraints_and_opaque_subschemas_stay_exact() {
        for (pinned, server) in [
            (
                json!({"type":"number","minimum":1}),
                json!({"type":"number","minimum":0}),
            ),
            (
                json!({"enum":["one","two"]}),
                json!({"enum":["two","three"]}),
            ),
            (json!({"enum":[1]}), json!({"enum":[1,2]})),
            (
                json!({"not":{"enum":["one"]}}),
                json!({"not":{"enum":["one","two"]}}),
            ),
        ] {
            assert!(output_compatible(&pinned, &server).is_err());
        }
    }

    #[test]
    fn index_status_progress_is_additive_for_v1_1_4_clients() {
        for (tool, nested_index) in [
            ("knowledge_index_status", false),
            ("knowledge_bases_get", true),
            ("knowledge_embedding_profile_get", true),
        ] {
            let (_, server_output) = crate::schema::tool_schemas(tool).expect("tool schema");
            let mut v1_1_4_pinned = server_output.clone();
            let target = if nested_index {
                &mut v1_1_4_pinned["properties"]["index"]
            } else {
                &mut v1_1_4_pinned
            };
            let required = target["required"].as_array().expect("required array");
            assert!(
                !required.iter().any(|field| field == "progress"),
                "{tool} must keep `progress` optional so v1.1.4 clients stay compatible"
            );
            assert!(
                target["properties"]
                    .as_object_mut()
                    .expect("properties")
                    .remove("progress")
                    .is_some(),
                "{tool} schema must advertise optional `progress`"
            );
            assert!(
                output_compatible(&v1_1_4_pinned, server_output).is_ok(),
                "{tool} output schema broke v1.1.4 additive compatibility"
            );
        }

        // New CLI also decodes a v1.1.4 server's `knowledge_index_status` output
        // that omits `progress`.
        let legacy_status = json!({
            "activeGenerationId": "abcdefghijklmnopqrstuvwx",
            "desiredGenerationId": "abcdefghijklmnopqrstuvwx",
            "desiredEpoch": "1",
            "activeState": "COMPLETE",
            "desiredState": "COMPLETE",
            "indexedCommitSha": "0".repeat(40),
            "headSha": "0".repeat(40),
            "dimensions": 1024,
            "fingerprint": format!("sha256:{}", "0".repeat(64)),
            "freshness": "current",
            "errorCode": null,
            "rebuildPending": null
        });
        let decoded = crate::decode_output::<crate::tools::IndexStatusGet>(legacy_status)
            .expect("v1.1.4 payload without progress must decode cleanly");
        assert_eq!(decoded.progress, None);
    }

    #[test]
    fn citation_hit_fields_are_additive_for_mixed_version_clients_and_servers() {
        for (tool, list_key) in [
            ("knowledge_search", "results"),
            ("knowledge_search_all", "results"),
            ("knowledge_structured_search", "items"),
        ] {
            let (_, server_output) = crate::schema::tool_schemas(tool).expect("tool schema");
            let mut v1_1_4_output = server_output.clone();
            let hit = &mut v1_1_4_output["properties"][list_key]["items"];
            let required: Vec<String> = hit["required"]
                .as_array()
                .expect("required array")
                .iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect();
            for field in ["displayTitle", "kind", "section"] {
                assert!(
                    !required.iter().any(|r| r == field),
                    "{tool} must keep `{field}` optional so v1.1.4 clients stay compatible"
                );
                assert!(
                    hit["properties"]
                        .as_object_mut()
                        .expect("properties")
                        .remove(field)
                        .is_some(),
                    "{tool} schema must declare optional `{field}`"
                );
            }
            // Old v1.1.4 client admits new server output schema.
            assert!(
                output_compatible(&v1_1_4_output, server_output).is_ok(),
                "{tool} output schema broke v1.1.4 client compatibility"
            );
            // New client admits old v1.1.4 server output schema omitting optional fields.
            assert!(
                output_compatible(server_output, &v1_1_4_output).is_ok(),
                "{tool} new client must admit v1.1.4 server output omitting optional fields"
            );
        }

        // New CLI decodes a v1.1.4 server's `knowledge_search` hit without displayTitle/kind/section.
        let legacy_search = json!({
            "results": [{
                "knowledgeBaseId": "abcdefghijklmnopqrstuvwx",
                "knowledgeBaseName": "Notes",
                "path": "guide.md",
                "documentId": null,
                "commitSha": "0".repeat(40),
                "blobSha": "1".repeat(40),
                "contentHash": format!("sha256:{}", "2".repeat(64)),
                "chunkIndex": 0,
                "span": {"startToken": 0, "endToken": 3, "startByte": 0, "endByte": 12},
                "snippet": "legacy text",
                "score": 0.5,
                "mode": "hybrid",
                "indexGenerationId": "abcdefghijklmnopqrstuvwx",
                "freshness": "current",
                "documentCitations": [],
                "assetRefs": [],
                "matchedRow": null
            }],
            "generationId": "abcdefghijklmnopqrstuvwx",
            "freshness": "current",
            "indexedCommitSha": "0".repeat(40),
            "headSha": "0".repeat(40),
            "indexNotices": []
        });
        let decoded = crate::decode_output::<crate::tools::KnowledgeSearch>(legacy_search)
            .expect("v1.1.4 search payload must decode cleanly");
        assert_eq!(decoded.results[0].display_title, None);
        assert_eq!(decoded.results[0].kind, None);
        assert!(decoded.results[0].section.is_empty());
    }

    #[test]
    fn closed_and_open_published_outputs_stay_additive_compatible() {
        // A 1.1.x/1.2.0 server pins closed outputs; a 1.2.1+ server publishes
        // open ones. Only the boolean differs: extra fields stay governed by
        // the property rules on both sides.
        let closed = json!({
            "type": "object", "additionalProperties": false,
            "required": ["results"],
            "properties": {"results": {
                "type": "array", "items": {
                    "type": "object", "additionalProperties": false,
                    "required": ["path"],
                    "properties": {"path": {"type": "string"}}
                }
            }}
        });
        let mut open = closed.clone();
        open["additionalProperties"] = json!(true);
        open["properties"]["results"]["items"]["additionalProperties"] = json!(true);
        assert!(output_compatible(&closed, &open).is_ok());
        assert!(output_compatible(&open, &closed).is_ok());
        // A new field may be always present; a known one may not become required.
        let mut extra_required = open.clone();
        extra_required["required"]
            .as_array_mut()
            .unwrap()
            .push(json!("extra"));
        extra_required["properties"]["extra"] = json!({"type": "boolean"});
        assert!(output_compatible(&closed, &extra_required).is_ok());
        assert!(output_compatible(&extra_required, &closed).is_err());
        let mut known_optional = closed.clone();
        known_optional["properties"]["extra"] = json!({"type": "boolean"});
        assert!(output_compatible(&known_optional, &extra_required).is_err());
        // An older server may omit an optional pinned property.
        let mut missing_optional = closed.clone();
        missing_optional["properties"]["hint"] = json!({"type": "string"});
        assert!(output_compatible(&missing_optional, &closed).is_ok());
        // A newer server may add an optional property, on either spelling.
        let mut extra_optional = closed.clone();
        extra_optional["properties"]["hint"] = json!({"type": "string"});
        assert!(output_compatible(&closed, &extra_optional).is_ok());
        assert!(output_compatible(&open, &extra_optional).is_ok());
        // A shared property may not drift.
        let mut drifted = open.clone();
        drifted["properties"]["results"]["items"]["properties"]["path"]["maxLength"] = json!(4);
        assert!(output_compatible(&closed, &drifted).is_err());
        // The old refusal of an opened input schema is untouched.
        let pinned_input = crate::schema::advertised_input("knowledge_search").unwrap();
        let mut opened_input = pinned_input.clone();
        opened_input["additionalProperties"] = json!(true);
        assert!(!input_compatible(pinned_input, &opened_input));
    }

    #[test]
    fn input_compatible_admits_bidirectional_optional_properties_and_rejects_drift() {
        for tool in [
            "knowledge_search",
            "knowledge_search_all",
            "knowledge_structured_search",
        ] {
            let pinned = crate::schema::advertised_input(tool).expect("advertised input");
            let mut v1_1_4 = pinned.clone();
            assert!(
                v1_1_4["properties"]
                    .as_object_mut()
                    .expect("properties")
                    .remove("kind")
                    .is_some(),
                "{tool} must declare optional `kind`"
            );
            if tool == "knowledge_structured_search" {
                v1_1_4["description"] = json!(
                    "Send at least one filter: query, type, title, a non-empty tags list, timestamp with after and/or before, or a non-empty structured list. timestamp.after must be earlier than timestamp.before."
                );
            }
            // Older server omitting optional `kind`: admitted.
            assert!(
                input_compatible(pinned, &v1_1_4),
                "{tool}: new client must admit older server missing optional `kind`"
            );
            // Newer server adding an optional property (and updating description): admitted.
            assert!(
                input_compatible(&v1_1_4, pinned),
                "{tool}: client must admit newer server adding optional `kind`"
            );
            let mut future = pinned.clone();
            future["properties"]["futureFilter"] = json!({"type": "string", "enum": ["a", "b"]});
            if tool == "knowledge_structured_search" {
                future["description"] = json!("Updated filter description with futureFilter.");
            }
            assert!(
                input_compatible(pinned, &future),
                "{tool}: client must admit future server adding optional property"
            );
            // Adding a REQUIRED property is rejected.
            let mut extra_required = future.clone();
            extra_required["required"]
                .as_array_mut()
                .expect("required")
                .push(json!("futureFilter"));
            assert!(
                !input_compatible(pinned, &extra_required),
                "{tool}: extra required property must be rejected"
            );
            // Adding a non-object property schema is rejected.
            let mut bad_prop = pinned.clone();
            bad_prop["properties"]["futureFilter"] = json!(true);
            assert!(
                !input_compatible(pinned, &bad_prop),
                "{tool}: non-object property schema must be rejected"
            );
            // Changing a kept property's schema is still rejected.
            if let Some(limit) = v1_1_4["properties"].get_mut("limit") {
                limit["maximum"] = json!(999);
                assert!(!input_compatible(pinned, &v1_1_4), "{tool}: bound drift");
            }
        }
        // Removing a required property (`query` on `knowledge_search`) is still rejected.
        let pinned = crate::schema::advertised_input("knowledge_search").expect("advertised input");
        let mut missing_required = pinned.clone();
        missing_required["properties"]
            .as_object_mut()
            .expect("properties")
            .remove("query");
        assert!(!input_compatible(pinned, &missing_required));
        // Opening `additionalProperties` is rejected even when adding an optional property.
        let mut open = pinned.clone();
        open["additionalProperties"] = json!(true);
        open["properties"]["futureFilter"] = json!({"type": "string"});
        assert!(!input_compatible(pinned, &open));
        // Description-only drift without optional property differences is rejected.
        let structured =
            crate::schema::advertised_input("knowledge_structured_search").expect("input");
        let mut desc_only = structured.clone();
        desc_only["description"] = json!("Different prose with identical properties.");
        assert!(!input_compatible(structured, &desc_only));
        // Adding `required` to a tool that had none (`knowledge_bases_list`) is rejected.
        let bases = crate::schema::advertised_input("knowledge_bases_list").expect("input");
        let mut bases_required = bases.clone();
        bases_required["properties"]["future"] = json!({"type": "string"});
        bases_required["required"] = json!(["future"]);
        assert!(!input_compatible(bases, &bases_required));
    }
}
