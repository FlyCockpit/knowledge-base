//! Additive compatibility for remote success data.
use std::collections::HashSet;

use serde_json::Value;

use crate::schema::{self, SchemaViolation};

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
                    // The separate required-fields check makes all new properties optional.
                    (before.len() == after.len()
                        || old.get("additionalProperties") == Some(&Value::Bool(false)))
                        && before.iter().all(|(name, child)| {
                            after.get(name).is_some_and(|other| extends(child, other))
                        })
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
}
