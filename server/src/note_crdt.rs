pub use ida_sync::note_crdt::*;

use serde_json::Value;

/// Read both legacy plain text and rich-text editor documents.
pub(crate) fn plain_text(content: String) -> String {
    if let Ok(document) = serde_json::from_str::<Value>(&content) {
        if let Some(root) = document.get("root") {
            return lexical_content(root);
        }
    }
    content
}

fn lexical_content(node: &Value) -> String {
    if let Some(text) = node["text"].as_str() {
        return text.to_owned();
    }
    if node["type"] == "linebreak" {
        return "\n".into();
    }
    let children = node["children"]
        .as_array()
        .into_iter()
        .flatten()
        .map(lexical_content)
        .collect::<Vec<_>>();
    children.join(
        if matches!(
            node["type"].as_str(),
            Some("root" | "list" | "table" | "tablerow")
        ) {
            "\n"
        } else {
            ""
        },
    )
}
