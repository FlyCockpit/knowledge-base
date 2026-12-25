//! Additive compatibility for remote tool schemas (success data and optional inputs).
use std::collections::HashSet;

use serde_json::Value;

use crate::schema::{self, SchemaViolation};

/// Where a server may narrow a pinned input schema with a KB-ID `enum`.
const NARROWABLE_KB_IDS: [&str; 2] = crate::mcp::scope::KB_ID_POINTERS;

/// Check the server's advertised input schema against the pinned input schema:
/// - Exact match (after stripping valid KB-ID `enum` narrowings on [`NARROWABLE_KB_IDS`]).
/// - Older server compatibility: a closed object schema (`additionalProperties: false`)
///   that omits one or more *optional* top-level properties from `pinned` (properties not
///   in `pinned.required`), while keeping every advertised property and all required fields
///   exact. When an optional property is omitted, root `description` prose may differ (e.g.
///   `knowledge_structured_search` listing its supported filters) as long as it stays a string.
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
        || old.len() != new.len()
    {
        return false;
    }
    let (Some(pinned_props), Some(server_props)) = (
        old.get("properties").and_then(Value::as_object),
        new.get("properties").and_then(Value::as_object),
    ) else {
        return false;
    };
    // Only allow omitting optional properties (older server); never adding unknown ones.
    if server_props.len() >= pinned_props.len() {
        return false;
    }
    let required = old.get("required").and_then(strings);
    if !server_props
        .iter()
        .all(|(name, prop)| pinned_props.get(name) == Some(prop))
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
    old.iter().all(|(key, before)| {
        let Some(after) = new.get(key) else {
            return false;
        };
        match key.as_str() {
            "properties" => true,
            "description" => before.is_string() && after.is_string(),
            "required" => strings(before).is_some_and(|fields| strings(after) == Some(fields)),
            _ => before == after,
        }
    })
}

/// Check the server's data schema against the pinned schema. The caller checks
/// the input schema and outer envelope separately.
pub fn output_compatible(pinned: &Value, server: &Value) -> Result<(), SchemaViolation> {
    schema::audit_schema(server)?;
    if extends(pinned, server) {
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
                    let closed = old.get("additionalProperties") == Some(&Value::Bool(false));
                    // The separate required-fields check keeps required fields identical:
                    // a newer server may add optional properties (when closed), and an older
                    // server may omit properties that are optional in pinned.
                    before.iter().all(|(name, child)| match after.get(name) {
                        Some(other) => extends(child, other),
                        None => {
                            closed
                                && !required
                                    .as_ref()
                                    .is_some_and(|fields| fields.contains(name.as_str()))
                        }
                    }) && (closed || after.keys().all(|name| before.contains_key(name)))
                }
                "required" => strings(before).is_some_and(|fields| strings(after) == Some(fields)),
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
        assert!(output_compatible(&pinned, &server).is_err());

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
    fn input_compatible_admits_older_server_missing_optional_kind_and_rejects_drift() {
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
            assert!(
                input_compatible(pinned, &v1_1_4),
                "{tool}: new client must admit older server missing optional `kind`"
            );
            // Adding an unknown property is still rejected.
            let mut extra = v1_1_4.clone();
            extra["properties"]["unknown"] = json!({"type": "boolean"});
            assert!(!input_compatible(pinned, &extra), "{tool}: extra property");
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
    }
}
