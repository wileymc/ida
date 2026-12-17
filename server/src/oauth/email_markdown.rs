use super::{is_hidden_email_element, strip_threaded_content};
use scraper::{ElementRef, Html};

// Convert only visible message content. Never carry executable HTML, remote
// images, signatures or quoted history into the Markdown reader.
pub(super) fn from_html(html: &str) -> Option<String> {
    let fragment = Html::parse_fragment(html);
    let markdown = render(fragment.root_element());
    let markdown = strip_threaded_content(markdown.trim());
    (!markdown.is_empty()).then_some(markdown)
}

fn escape(text: &str) -> String {
    let mut output = String::new();
    for character in text.chars() {
        if "\\`*_{}[]<>#|!~".contains(character) {
            output.push('\\');
        }
        output.push(character);
    }
    output
}

fn wrap(text: String, delimiter: &str) -> String {
    if text.trim().is_empty() {
        return text;
    }
    let leading = &text[..text.len() - text.trim_start().len()];
    let trailing = &text[text.trim_end().len()..];
    format!("{leading}{delimiter}{}{delimiter}{trailing}", text.trim())
}

fn inline_formats(element: ElementRef<'_>) -> u8 {
    let tag = element.value().name();
    let mut formats = 0;
    let style = element.value().attr("style").unwrap_or_default();
    let declarations = style
        .split(';')
        .filter_map(|declaration| declaration.split_once(':'))
        .map(|(property, value)| {
            (
                property.trim().to_ascii_lowercase(),
                value.trim().to_ascii_lowercase(),
            )
        })
        .collect::<Vec<_>>();
    let styled = |property: &str, values: &[&str]| {
        declarations
            .iter()
            .any(|(key, value)| key == property && values.contains(&value.as_str()))
    };
    if matches!(tag, "b" | "strong")
        || styled(
            "font-weight",
            &["bold", "bolder", "600", "700", "800", "900"],
        )
    {
        formats |= 1;
    }
    if matches!(tag, "i" | "em") || styled("font-style", &["italic", "oblique"]) {
        formats |= 2;
    }
    if matches!(tag, "s" | "del" | "strike")
        || declarations.iter().any(|(key, value)| {
            matches!(key.as_str(), "text-decoration" | "text-decoration-line")
                && value.contains("line-through")
        })
    {
        formats |= 4;
    }
    formats
}

fn render(element: ElementRef<'_>) -> String {
    render_styled(element, 0)
}

fn render_styled(element: ElementRef<'_>, inherited: u8) -> String {
    if is_hidden_email_element(element)
        || element.value().attr("hidden").is_some()
        || element.value().attr("style").is_some_and(|style| {
            style.split(';').any(|declaration| {
                declaration
                    .split_once(':')
                    .is_some_and(|(property, value)| {
                        (property.trim().eq_ignore_ascii_case("display")
                            && value.trim().eq_ignore_ascii_case("none"))
                            || (property.trim().eq_ignore_ascii_case("visibility")
                                && value.trim().eq_ignore_ascii_case("hidden"))
                    })
            })
        })
    {
        return String::new();
    }
    let tag = element.value().name();
    let formats = inline_formats(element);
    if matches!(
        tag,
        "img" | "iframe" | "object" | "input" | "button" | "head"
    ) {
        return String::new();
    }
    if matches!(tag, "pre" | "code") {
        let text = element.text().collect::<String>();
        let fence = "`".repeat(
            text.split(|c| c != '`')
                .map(str::len)
                .max()
                .unwrap_or(0)
                .max(2)
                + 1,
        );
        return if tag == "pre" {
            format!("\n\n{fence}\n{text}\n{fence}\n\n")
        } else {
            format!("{fence} {text} {fence}")
        };
    }
    if tag == "table" {
        let mut rows = Vec::new();
        for row in element
            .descendants()
            .filter_map(ElementRef::wrap)
            .filter(|node| node.value().name() == "tr")
        {
            if is_hidden_email_element(row) {
                continue;
            }
            let cells = row
                .children()
                .filter_map(ElementRef::wrap)
                .filter(|cell| matches!(cell.value().name(), "td" | "th"))
                .map(|cell| {
                    render_styled(cell, inherited | formats)
                        .trim()
                        .replace('\n', " ")
                })
                .collect::<Vec<_>>();
            if !cells.is_empty() {
                rows.push(cells);
            }
        }
        let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
        let mut table = String::from("\n\n");
        for (index, mut row) in rows.into_iter().enumerate() {
            row.resize(columns, String::new());
            table.push_str(&format!("| {} |\n", row.join(" | ")));
            if index == 0 {
                table.push_str(&format!("|{}\n", " --- |".repeat(columns)));
            }
        }
        table.push('\n');
        return table;
    }
    let mut content = String::new();
    for child in element.children() {
        if let Some(text) = child.value().as_text() {
            // HTML collapses whitespace even across adjacent inline elements.
            let mut space = false;
            for character in text.chars() {
                if character.is_whitespace() {
                    if !space {
                        content.push(' ');
                    }
                    space = true;
                } else {
                    content.push_str(&escape(&character.to_string()));
                    space = false;
                }
            }
        } else if let Some(child) = ElementRef::wrap(child) {
            content.push_str(&render_styled(child, inherited | formats));
        }
    }
    for (flag, delimiter) in [(1, "**"), (2, "*"), (4, "~~")] {
        if formats & flag != 0 && inherited & flag == 0 {
            content = wrap(content, delimiter);
        }
    }
    if tag == "a" {
        if let Some(href) = element.value().attr("href").map(str::trim) {
            if reqwest::Url::parse(href)
                .is_ok_and(|url| matches!(url.scheme(), "http" | "https" | "mailto" | "tel"))
            {
                let destination = href
                    .replace(' ', "%20")
                    .replace('<', "%3C")
                    .replace('>', "%3E")
                    .replace('\n', "%0A")
                    .replace('\r', "%0D");
                let label = if content.trim().is_empty() {
                    escape(href)
                } else {
                    content.trim().to_string()
                };
                return format!("[{label}](<{destination}>)");
            }
        }
        return content;
    }
    match tag {
        "br" => "  \n".into(),
        "hr" => "\n\n---\n\n".into(),
        "li" => {
            let parent = element.parent().and_then(ElementRef::wrap);
            let marker = if parent.is_some_and(|parent| parent.value().name() == "ol") {
                let start = parent
                    .and_then(|parent| parent.value().attr("start"))
                    .and_then(|start| start.parse::<usize>().ok())
                    .unwrap_or(1);
                let index = element
                    .prev_siblings()
                    .filter_map(ElementRef::wrap)
                    .filter(|sibling| sibling.value().name() == "li")
                    .count();
                format!("{}.", start.saturating_add(index))
            } else {
                "-".into()
            };
            let indent = " ".repeat(marker.len() + 1);
            format!(
                "\n{marker} {}\n",
                content.trim().replace('\n', &format!("\n{indent}"))
            )
        }
        "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => format!(
            "\n\n{} {}\n\n",
            "#".repeat(tag[1..].parse().unwrap_or(3)),
            content.trim()
        ),
        "table" | "p" | "div" | "section" | "ul" | "ol" => format!("\n\n{}\n\n", content.trim()),
        _ => content,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_links_and_semantic_and_inline_styles() {
        let markdown = from_html(r#"<p>Read <a href="https://docs.test/a_(b)?x=1&amp;y=2">the <em>proposal</em></a>.</p><p><strong>Bold</strong> <span style="font-style: italic">italic</span> <span style="text-decoration:line-through">removed</span></p><ol start="3"><li>First</li><li>Second</li></ol>"#).unwrap();
        assert!(markdown.contains("[the *proposal*](<https://docs.test/a_(b)?x=1&y=2>)"));
        assert!(markdown.contains("**Bold** *italic* ~~removed~~"));
        assert!(markdown.contains("3. First"));
        assert!(markdown.contains("4. Second"));
    }

    #[test]
    fn preserves_tables_code_and_intraword_emphasis() {
        let markdown = from_html(r#"<p>pre<em>fix</em>ed <code>a * b</code></p><table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody><tr><td>One</td><td>Two</td></tr></tbody></table><pre>line one\nline two</pre>"#).unwrap();
        assert!(markdown.contains("pre*fix*ed"));
        assert!(markdown.contains("``` a * b ```"));
        assert!(markdown.contains("| Name | Value |\n| --- | --- |\n| One | Two |"));
        assert_eq!(markdown.matches("| --- | --- |").count(), 1);
    }

    #[test]
    fn avoids_duplicate_delimiters_from_nested_email_styles() {
        let markdown = from_html(r#"<p><b><span style="font-weight:700">bold</span></b> <i><span style="font-style:italic">italic</span></i> <a href="https://docs.test" style="font-style:italic">link</a></p>"#).unwrap();
        assert_eq!(markdown, "**bold** *italic* [*link*](<https://docs.test>)");
    }

    #[test]
    fn escapes_literal_markdown_and_excludes_unsafe_and_quoted_content() {
        let markdown = from_html(r#"<p>*literal* [label] &lt;img&gt; <a href="javascript:alert(1)">unsafe</a></p><script>alert(1)</script><div class="gmail_quote">history</div><div class="gmail_signature">signature</div><img src="https://tracker.test/pixel">"#).unwrap();
        assert_eq!(markdown, r#"\*literal\* \[label\] \<img\> unsafe"#);
    }
}
