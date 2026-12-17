use super::resources;
use serde_json::{json, Value};

fn parameter(name: &str, location: &str, required: bool, schema: Value) -> Value {
    json!({"name":name,"in":location,"required":required,"schema":schema})
}
fn operation(
    id: &str,
    summary: &str,
    parameters: Vec<Value>,
    body: Option<Value>,
    response: Value,
    status: &str,
) -> Value {
    let mut value = json!({"operationId":id,"summary":summary,"parameters":parameters,"responses":{status:{"description":"Success","content":{"application/json":{"schema":response}}},"default":{"description":"API error","content":{"application/json":{"schema":{"$ref":"#/components/schemas/Error"}}}}}});
    if let Some(schema) = body {
        value["requestBody"] =
            json!({"required":true,"content":{"application/json":{"schema":schema}}});
    }
    value
}
fn field_schema(key: &str, default: &Value) -> Value {
    match key {
        "status" => {
            json!({"type":"string","enum":["backlog","todo","in_progress","done","canceled"]})
        }
        "due_date" => json!({"type":["string","null"],"format":"date"}),
        "meeting_class" => json!({"enum":["internal","partner","external",null]}),
        "assignees" => json!({"type":"array","items":{"type":"string"}}),
        "estimated_deal_size" | "ended_at" | "total_duration" => {
            json!({"type":["integer","null"],"format":"int64"})
        }
        _ if default.is_boolean() => json!({"type":"boolean"}),
        _ if default.is_number() => json!({"type":"integer","format":"int64"}),
        _ if default.is_null() => json!({"type":["string","null"]}),
        _ => json!({"type":"string"}),
    }
}
pub fn document() -> Value {
    let mut paths = json!({});
    let mut schemas = json!({"Error":{"type":"object","required":["error"],"properties":{"error":{"type":"object","required":["code","message","request_id"],"properties":{"code":{"type":"string"},"message":{"type":"string"},"request_id":{"type":"string","format":"uuid"}}}}}});
    for r in resources::resources() {
        let mut properties = json!({});
        for (k, v) in r.defaults.as_object().unwrap() {
            properties[k] = field_schema(k, v);
        }
        properties["id"] = json!({"type":"string","format":"uuid","description":"Optional caller-generated UUID on create; existing IDs on updates."});
        if matches!(r.name, "account-notes" | "session-notes" | "talk-tracks") {
            properties["text"] = json!({"type":"string","description":"Plain text converted to IDA editor content. Mutually exclusive with content."});
        }
        let schema_name = r.field.to_string();
        schemas[format!("{schema_name}Create")] = json!({"type":"object","additionalProperties":false,"properties":properties,"required":r.required});
        schemas[format!("{schema_name}Patch")] =
            json!({"type":"object","additionalProperties":false,"properties":properties});
        let mut read_properties = properties.clone();
        read_properties.as_object_mut().unwrap().remove("text");
        read_properties["id"] = json!({"type":"string"});
        for field in ["created_at", "updated_at"] {
            read_properties[field] = json!({"type":"integer","format":"int64","readOnly":true});
        }
        for field in [
            "vault_id",
            "owner_email",
            "author_email",
            "crdt_state",
            "person_identity",
        ] {
            read_properties[field] = json!({"type":["string","null"],"readOnly":true});
        }
        schemas[&schema_name] =
            json!({"type":"object","properties":read_properties,"required":["id"]});
        let reference = json!({"$ref":format!("#/components/schemas/{schema_name}")});
        let envelope = json!({"type":"object","required":["data"],"properties":{"data":reference}});
        let collection = format!("/workspaces/{{workspace}}/{}", r.name);
        let item = format!("{collection}/{{id}}");
        let workspace = parameter("workspace", "path", true, json!({"type":"string"}));
        let id = parameter("id", "path", true, json!({"type":"string"}));
        let mut params = vec![
            workspace.clone(),
            parameter(
                "limit",
                "query",
                false,
                json!({"type":"integer","minimum":1,"maximum":500,"default":100}),
            ),
        ];
        for key in ["after", "q", "account_id", "session_id", "person_id"] {
            params.push(parameter(key, "query", false, json!({"type":"string"})));
        }
        paths[&collection]["get"] = operation(
            &format!("list_{}", r.field),
            &format!("List {} visible in a workspace", r.name),
            params,
            None,
            json!({"type":"object","required":["data","has_more","next_cursor"],"properties":{"data":{"type":"array","items":reference},"has_more":{"type":"boolean"},"next_cursor":{"type":["string","null"],"description":"Pass as after to fetch the next page"}}}),
            "200",
        );
        paths[&item]["get"] = operation(
            &format!("get_{}", r.field),
            &format!("Get {} by ID", r.name),
            vec![workspace.clone(), id.clone()],
            None,
            envelope.clone(),
            "200",
        );
        if r.name != "stage-transitions" {
            paths[&collection]["post"] = operation(
                &format!("create_{}", r.field),
                &format!("Create {}", r.name),
                vec![workspace.clone()],
                Some(json!({"$ref":format!("#/components/schemas/{schema_name}Create")})),
                envelope.clone(),
                "201",
            );
            paths[&item]["patch"] = operation(
                &format!("update_{}", r.field),
                &format!("Update supplied fields of {}", r.name),
                vec![workspace.clone(), id.clone()],
                Some(json!({"$ref":format!("#/components/schemas/{schema_name}Patch")})),
                envelope,
                "200",
            );
            paths[&item]["delete"] = operation(
                &format!("delete_{}", r.field),
                &format!("Delete {} through IDA sync", r.name),
                vec![workspace, id],
                None,
                json!({"type":"object","properties":{"data":{"type":"object","properties":{"id":{"type":"string"},"deleted":{"const":true}}}}}),
                "200",
            );
        }
    }
    paths["/workspaces/{workspace}/account-notes/{id}/append"]["post"] = operation(
        "append_account_note",
        "Append text or rich content to an account note while preserving its existing content",
        vec![
            parameter("workspace", "path", true, json!({"type":"string"})),
            parameter("id", "path", true, json!({"type":"string"})),
        ],
        Some(
            json!({"type":"object","additionalProperties":false,"required":["expected_updated_at"],"oneOf":[{"required":["text"],"not":{"required":["content"]}},{"required":["content"],"not":{"required":["text"]}}],"properties":{"text":{"type":"string","minLength":1,"description":"Plain text appended as new paragraphs"},"content":{"type":"string","description":"Serialized Lexical document whose root children are appended without replacing existing nodes"},"expected_updated_at":{"type":"integer","format":"int64","description":"Version from GET; mismatches return 409 without changing the note"}}}),
        ),
        json!({"type":"object","required":["data"],"properties":{"data":{"$ref":"#/components/schemas/account_notes"}}}),
        "200",
    );
    paths[super::comment_imports::PATH]["post"] = operation(
        "import_account_comment",
        "Import a manual Account Intelligence update with original authorship (workspace admin and API token required)",
        vec![parameter("workspace", "path", true, json!({"type":"string"}))],
        Some(json!({
            "type":"object", "additionalProperties":false,
            "required":["id","account_id","source_account_id","source_event_id","source_date","author_email","content"],
            "properties":{
                "id":{"type":"string","format":"uuid","description":"Stable UUIDv8 derived from the workspace, destination account and Account Intelligence event"},
                "account_id":{"type":"string"},
                "source_account_id":{"type":"string"},
                "source_event_id":{"type":"string"},
                "source_date":{"type":"string","format":"date-time","description":"Original event time, used as the comment creation time (Unix seconds) and retained in full in the import receipt"},
                "author_email":{"type":"string","format":"email"},
                "content":{"type":"string","minLength":1}
            }
        })),
        json!({
            "type":"object", "required":["data","replayed"],
            "properties":{
                "data":{"$ref":"#/components/schemas/account_comments"},
                "replayed":{"type":"boolean"}
            }
        }),
        "200",
    );
    let workspace_schema = json!({"type":"object","properties":{"name":{"type":"string","minLength":1},"slug":{"type":["string","null"]},"logo_url":{"type":["string","null"]},"org_id":{"type":["string","null"]},"fiscal_year_config":{"type":["object","null"]},"account_stages":{},"calendar_domain_rules":{"type":["object","null"]}}});
    paths["/workspaces"]["get"] = operation(
        "list_workspaces",
        "List accessible workspaces",
        vec![],
        None,
        json!({"type":"object","properties":{"data":{"type":"array","items":{"type":"object"}}}}),
        "200",
    );
    let mut create_workspace = workspace_schema.clone();
    create_workspace["required"] = json!(["name"]);
    paths["/workspaces"]["post"] = operation(
        "create_workspace",
        "Create a workspace",
        vec![],
        Some(create_workspace),
        json!({"type":"object"}),
        "201",
    );
    for method in ["get", "patch"] {
        paths["/workspaces/{workspace}"][method] = operation(
            &format!("{method}_workspace"),
            "Read or update workspace settings",
            vec![parameter(
                "workspace",
                "path",
                true,
                json!({"type":"string"}),
            )],
            if method == "patch" {
                let mut patch = workspace_schema.clone();
                patch["properties"]
                    .as_object_mut()
                    .unwrap()
                    .remove("org_id");
                patch["additionalProperties"] = json!(false);
                Some(patch)
            } else {
                None
            },
            json!({"type":"object"}),
            "200",
        );
    }
    paths["/me"]["get"] = operation(
        "get_current_user",
        "Get authenticated identity",
        vec![],
        None,
        json!({"type":"object","required":["email"],"properties":{"email":{"type":"string"},"name":{"type":"string"}}}),
        "200",
    );
    paths["/tokens"]["get"] = operation(
        "list_tokens",
        "List your tokens without secrets",
        vec![],
        None,
        json!({"type":"object"}),
        "200",
    );
    paths["/tokens"]["post"] = operation(
        "create_token",
        "Create an expiring token (Google/session authentication only)",
        vec![],
        Some(
            json!({"type":"object","additionalProperties":false,"required":["name"],"properties":{"name":{"type":"string","minLength":1,"maxLength":100},"scopes":{"type":"array","items":{"enum":["read","write","admin"]},"default":["read","write"]},"expires_in_days":{"type":"integer","minimum":1,"maximum":365,"default":90}}}),
        ),
        json!({"type":"object","properties":{"data":{"type":"object","properties":{"token":{"type":"string","description":"Secret returned exactly once"}}}}}),
        "201",
    );
    paths["/tokens/{id}"]["delete"] = operation(
        "revoke_token",
        "Revoke your API token",
        vec![parameter("id", "path", true, json!({"type":"string"}))],
        None,
        json!({"type":"object"}),
        "200",
    );
    for path in ["/openapi.json", "/capabilities"] {
        let mut op = operation(
            if path == "/capabilities" {
                "get_capabilities"
            } else {
                "get_openapi"
            },
            "Discover the versioned API",
            vec![],
            None,
            json!({"type":"object"}),
            "200",
        );
        op["security"] = json!([]);
        paths[path]["get"] = op;
    }
    let product = super::product::document();
    for (path, methods) in product["paths"].as_object().unwrap() {
        paths[path] = methods.clone();
        for op in paths[path].as_object_mut().unwrap().values_mut() {
            op["responses"]["default"] = json!({"description":"API error","content":{"application/json":{"schema":{"$ref":"#/components/schemas/Error"}}}});
        }
    }
    for (name, schema) in product["components"]["schemas"].as_object().unwrap() {
        schemas[name] = schema.clone();
    }
    let mut token_request =
        paths["/tokens"]["post"]["requestBody"]["content"]["application/json"]["schema"].clone();
    token_request["properties"]["scopes"]["items"]["enum"] =
        json!(["read", "write", "admin", "integrations"]);
    paths["/tokens"]["post"]["requestBody"]["content"]["application/json"]["schema"] =
        token_request.clone();
    paths["/auth/device"]["post"] = operation(
        "start_device_login",
        "Start browser sign-in for the CLI",
        vec![],
        Some(token_request),
        json!({"type":"object","required":["device_code","user_code","verification_uri","expires_in","interval"],"properties":{"device_code":{"type":"string"},"user_code":{"type":"string"},"verification_uri":{"type":"string"},"expires_in":{"type":"integer"},"interval":{"type":"integer"}}}),
        "201",
    );
    paths["/auth/device/poll"]["post"] = operation(
        "poll_device_login",
        "Exchange approved device grant for a token",
        vec![],
        Some(
            json!({"type":"object","required":["device_code"],"additionalProperties":false,"properties":{"device_code":{"type":"string"}}}),
        ),
        json!({"type":"object"}),
        "200",
    );
    paths["/auth/device"]["post"]["security"] = json!([]);
    paths["/auth/device/poll"]["post"]["security"] = json!([]);
    for (path, methods) in paths.as_object_mut().unwrap() {
        for (method, op) in methods.as_object_mut().unwrap() {
            if op["security"] != json!([]) {
                let verb =
                    axum::http::Method::from_bytes(method.to_uppercase().as_bytes()).unwrap();
                op["x-ida-scopes"] = json!(super::auth::required_scopes(&verb, path));
            }
        }
    }
    json!({"openapi":"3.1.0","info":{"title":"IDA Public API","version":"1.0.0","description":"Agent-facing non-chat product API. API tokens are personal, expiring, and constrained by current IDA permissions. PATCH preserves omitted fields; writes use IDA's existing sync semantics. Collection pagination is ordered by ID. Errors include a request ID."},"servers":[{"url":"/api/v1"}],"security":[{"bearerAuth":[]}],"paths":paths,"components":{"securitySchemes":{"bearerAuth":{"type":"http","scheme":"bearer","description":"IDA personal API token (ida_pat_...) or Google OAuth access token"}},"schemas":schemas}})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn spec_has_unique_operations_and_all_resources() {
        let doc = document();
        let mut ids = std::collections::HashSet::new();
        for (_, path) in doc["paths"].as_object().unwrap() {
            for (_, op) in path.as_object().unwrap() {
                assert!(ids.insert(op["operationId"].as_str().unwrap()));
            }
        }
        assert!(ids.contains("create_accounts"));
        assert!(!ids.contains("delete_account_stage_transitions"));
    }

    #[test]
    fn public_contract_excludes_application_only_operations() {
        let doc = document();
        let paths = doc["paths"].as_object().unwrap();
        assert!(!paths
            .keys()
            .any(|path| path.starts_with("/sync") || path.starts_with("/admin")));
        for path in [
            "/email/admin/payment-campaign",
            "/email/admin/payment-campaign/test",
            "/email/admin/payment-campaign/launch",
            "/email/send-beta-invite",
            "/email/send-download-link",
            "/email/marketing/unsubscribe/{token}",
            "/billing/subscription/checkout",
            "/billing/subscription/checkout/confirm",
            "/billing/subscription/portal",
            "/google/calendar/auto-link",
            "/google/calendar/watch",
            "/integrations/gong/oauth/callback",
        ] {
            assert!(
                !paths.contains_key(path),
                "Application-only path leaked into v1: {path}"
            );
        }
        for path in [
            "/workspaces/{workspace}/accounts",
            "/email/notification-preferences",
            "/email/send-org-invite",
            "/billing/subscription",
            "/google/calendar/sync",
            "/google/gmail/account-email-page",
            "/integrations/gong/import-session",
            "/people/identity",
            "/enrichment/hunter/domain-search",
        ] {
            assert!(
                paths.contains_key(path),
                "Missing supported public path: {path}"
            );
        }
        assert_eq!(
            paths["/email/send-org-invite"]["post"]["x-ida-scopes"],
            json!(["write", "admin"])
        );
    }

    #[test]
    fn derived_contracts_preserve_serde_names_optionality_and_response_shapes() {
        let doc = document();
        let schemas = &doc["components"]["schemas"];
        let gong = &schemas["ImportSessionRequest"];
        assert!(gong["properties"]["vaultId"].is_object());
        assert!(gong["properties"]["sessionId"].is_object());
        assert!(gong["properties"].get("vault_id").is_none());
        assert!(!gong["required"]
            .as_array()
            .unwrap()
            .contains(&json!("forceRefresh")));
        let query = &doc["paths"]["/integrations/gong/status"]["get"]["parameters"];
        assert_eq!(query[0]["name"], "vaultId");
        assert_eq!(query[0]["required"], true);
        assert!(schemas["HunterDomainSearchRequest"]["properties"]["decisionMaker"].is_object());
        // Even the multiline serde(default = ...) fields are optional inputs.
        assert!(schemas["CalendarMetricsConfigInput"]
            .get("required")
            .is_none());
        assert_eq!(
            doc["paths"]["/google/gmail/account-email-page"]["get"]["responses"]["200"]["content"]
                ["application/json"]["schema"]["$ref"],
            "#/components/schemas/AccountEmailPage"
        );
        assert!(
            doc["paths"]["/integrations/gong/config"]["delete"]["responses"]["204"].is_object()
        );
    }

    #[test]
    fn all_schema_references_resolve() {
        fn check(value: &Value, doc: &Value) {
            match value {
                Value::Object(fields) => {
                    if let Some(reference) = fields.get("$ref").and_then(Value::as_str) {
                        let pointer = reference.strip_prefix('#').expect("Local schema reference");
                        assert!(
                            doc.pointer(pointer).is_some(),
                            "Unresolved schema: {reference}"
                        );
                    }
                    for field in fields.values() {
                        check(field, doc);
                    }
                }
                Value::Array(values) => {
                    for value in values {
                        check(value, doc);
                    }
                }
                _ => {}
            }
        }
        let doc = document();
        check(&doc, &doc);
    }
}
