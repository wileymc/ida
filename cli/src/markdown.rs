//! Convert Markdown into the Lexical nodes registered by IDA's notes editor.
use pulldown_cmark::{CodeBlockKind, Event, Options, Parser, Tag};
use serde_json::{json, Value};

fn element(kind: &str) -> Value {
    json!({"type":kind,"version":1,"children":[],"direction":null,"format":"","indent":0})
}
fn text(value: &str, format: u32) -> Value {
    json!({"type":"text","version":1,"text":value,"format":format,"detail":0,"mode":"normal","style":""})
}
fn children(node: &mut Value) -> &mut Vec<Value> {
    node["children"].as_array_mut().unwrap()
}
fn safe_link(url: &str) -> bool {
    !url.chars().any(char::is_control)
        && (url.starts_with('#')
            || (url.starts_with('/') && !url.starts_with("//"))
            || url::Url::parse(url)
                .is_ok_and(|u| matches!(u.scheme(), "http" | "https" | "mailto")))
}

pub fn convert(markdown: &str) -> String {
    let mut stack = vec![element("root")];
    let mut formats = vec![0u32];
    let mut list_values = Vec::<u64>::new();
    for event in Parser::new_ext(
        markdown,
        Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS,
    ) {
        match event {
            Event::Start(tag) => {
                let inherited = *formats.last().unwrap();
                let mut format = inherited;
                let node = match tag {
                    Tag::Paragraph | Tag::HtmlBlock => element("paragraph"),
                    Tag::Heading { level, .. } => {
                        let mut n = element("heading");
                        n["tag"] = json!(level.to_string());
                        n
                    }
                    Tag::BlockQuote(_) => element("quote"),
                    Tag::CodeBlock(kind) => {
                        let mut n = element("code");
                        if let CodeBlockKind::Fenced(info) = kind {
                            n["language"] = json!(info.split_whitespace().next().unwrap_or(""));
                        }
                        n
                    }
                    Tag::List(start) => {
                        let mut n = element("list");
                        n["listType"] = json!(if start.is_some() { "number" } else { "bullet" });
                        n["tag"] = json!(if start.is_some() { "ol" } else { "ul" });
                        n["start"] = json!(start.unwrap_or(1));
                        list_values.push(start.unwrap_or(1));
                        n
                    }
                    Tag::Item => {
                        let mut n = element("listitem");
                        let value = list_values.last_mut().unwrap();
                        n["value"] = json!(*value);
                        *value += 1;
                        n
                    }
                    Tag::Link {
                        dest_url, title, ..
                    } if safe_link(&dest_url) => {
                        let mut n = element("link");
                        n["url"] = json!(dest_url.as_ref());
                        n["title"] = json!(title.as_ref());
                        n["rel"] = json!("noreferrer");
                        n["target"] = Value::Null;
                        n
                    }
                    Tag::Strong => {
                        format |= 1;
                        element("span")
                    }
                    Tag::Emphasis => {
                        format |= 2;
                        element("span")
                    }
                    Tag::Strikethrough => {
                        format |= 4;
                        element("span")
                    }
                    // Images become alt text, and unsafe links become their label.
                    _ => element("span"),
                };
                formats.push(format);
                stack.push(node);
            }
            Event::End(_) => {
                let mut node = stack.pop().unwrap();
                formats.pop();
                let kind = node["type"].as_str().unwrap().to_string();
                let parent = stack.last_mut().unwrap();
                match kind.as_str() {
                    "span" => children(parent).extend(children(&mut node).drain(..)),
                    "paragraph"
                        if matches!(parent["type"].as_str(), Some("listitem" | "quote")) =>
                    {
                        if !children(parent).is_empty() {
                            children(parent).push(json!({"type":"linebreak","version":1}));
                        }
                        children(parent).extend(children(&mut node).drain(..));
                    }
                    "list" => {
                        list_values.pop();
                        if parent["type"] == "listitem" {
                            // Lexical nests lists inside a separate list item.
                            let mut wrapper = element("listitem");
                            wrapper["value"] = parent["value"].clone();
                            children(&mut wrapper).push(node);
                            // Save wrapper for insertion after this parent item closes.
                            parent["nestedLists"]
                                .as_array_mut()
                                .map(|v| v.push(wrapper.clone()))
                                .unwrap_or_else(|| {
                                    parent["nestedLists"] = json!([wrapper]);
                                });
                        } else {
                            children(parent).push(node);
                        }
                    }
                    "listitem" => {
                        let nested = node.as_object_mut().unwrap().remove("nestedLists");
                        children(parent).push(node);
                        if let Some(Value::Array(nested)) = nested {
                            children(parent).extend(nested);
                        }
                    }
                    _ => {
                        children(parent).push(node);
                    }
                }
            }
            Event::Text(t) | Event::Html(t) | Event::InlineHtml(t) => {
                children(stack.last_mut().unwrap()).push(text(&t, *formats.last().unwrap()));
            }
            Event::Code(t) => {
                children(stack.last_mut().unwrap()).push(text(&t, *formats.last().unwrap() | 16))
            }
            Event::SoftBreak => {
                children(stack.last_mut().unwrap()).push(text(" ", *formats.last().unwrap()))
            }
            Event::HardBreak => {
                children(stack.last_mut().unwrap()).push(json!({"type":"linebreak","version":1}))
            }
            Event::Rule => {
                let mut n = element("paragraph");
                children(&mut n).push(text("---", 0));
                children(stack.last_mut().unwrap()).push(n);
            }
            Event::TaskListMarker(checked) => {
                let item = stack
                    .iter_mut()
                    .rev()
                    .find(|n| n["type"] == "listitem")
                    .unwrap();
                item["checked"] = json!(checked);
                let list = stack
                    .iter_mut()
                    .rev()
                    .find(|n| n["type"] == "list")
                    .unwrap();
                list["listType"] = json!("check");
            }
            _ => {}
        }
    }
    let mut root = stack.pop().unwrap();
    if children(&mut root).is_empty() {
        children(&mut root).push(element("paragraph"));
    }
    json!({"root":root}).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn doc(md: &str) -> Value {
        serde_json::from_str(&convert(md)).unwrap()
    }
    #[test]
    fn headings_inline_styles_and_safe_links() {
        let d = doc("## Heading\n\n**Bold _both_** ~~gone~~ `code` [link](https://example.com) [bad](javascript:alert) <script>");
        assert_eq!(d["root"]["children"][0]["tag"], "h2");
        let c = d["root"]["children"][1]["children"].as_array().unwrap();
        assert!(c.iter().any(|n| n["text"] == "both" && n["format"] == 3));
        assert!(c.iter().any(|n| n["text"] == "code" && n["format"] == 16));
        assert!(c
            .iter()
            .any(|n| n["type"] == "link" && n["url"] == "https://example.com"));
        assert!(!convert("[bad](javascript:alert)").contains("javascript:"));
        assert!(c.iter().any(|n| n["text"] == "<script>"));
    }
    #[test]
    fn lists_code_quotes_and_tasks() {
        let d = doc("3. first\n   - nested\n4. second\n\n> quoted\n\n```sql\nselect 1;\n```\n\n- [x] done\n- [ ] todo");
        let c = &d["root"]["children"];
        assert_eq!(c[0]["start"], 3);
        assert_eq!(c[0]["children"][0]["value"], 3);
        assert_eq!(c[0]["children"][1]["children"][0]["type"], "list");
        assert_eq!(c[0]["children"][2]["value"], 4);
        assert_eq!(c[1]["type"], "quote");
        assert_eq!(c[2]["language"], "sql");
        assert_eq!(c[3]["listType"], "check");
        assert_eq!(c[3]["children"][0]["checked"], true);
    }
}
