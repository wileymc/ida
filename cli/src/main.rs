use clap::{Args, Parser, Subcommand};
mod markdown;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    path::PathBuf,
    time::Duration,
};

#[derive(Parser)]
#[command(
    name = "ida",
    version,
    about = "Work with IDA from a terminal or an agent. JSON output by default."
)]
struct Cli {
    #[arg(long, global = true, env = "IDA_API_URL")]
    server: Option<String>,
    #[arg(long, global = true, env = "IDA_WORKSPACE")]
    workspace: Option<String>,
    #[arg(long, global = true, env = "IDA_CONFIG")]
    config: Option<PathBuf>,
    #[arg(long, global = true)]
    pretty: bool,
    #[command(subcommand)]
    command: Command,
}
#[derive(Subcommand)]
enum Command {
    /// Authenticate, inspect, or remove locally stored credentials.
    Auth {
        #[command(subcommand)]
        command: AuthCommand,
    },
    /// Discover non-chat resources and their supported fields.
    Capabilities,
    /// Print the OpenAPI 3.1 document.
    Schema,
    /// Get the currently authenticated user.
    Whoami,
    /// Manage workspaces and their settings.
    Workspaces {
        #[command(subcommand)]
        command: WorkspaceCommand,
    },
    /// Manage accounts, tasks, sessions, notes, people, and other records.
    #[command(flatten)]
    Resource(ResourceCommands),
    /// Call any versioned endpoint. PATH is relative to /api/v1.
    Request {
        method: String,
        path: String,
        #[arg(long)]
        body: Option<String>,
        #[arg(long="query",value_parser=parse_pair)]
        query: Vec<(String, String)>,
        #[arg(long)]
        output: Option<PathBuf>,
    },
}
#[derive(Subcommand)]
enum ResourceCommands {
    Accounts(ResourceArgs),
    Tasks(ResourceArgs),
    Sessions(ResourceArgs),
    AccountNotes(ResourceArgs),
    SessionNotes(ResourceArgs),
    Comments(ResourceArgs),
    Transcripts(ResourceArgs),
    Resources(ResourceArgs),
    TalkTracks(ResourceArgs),
    People(ResourceArgs),
    AccountPeople(ResourceArgs),
    SessionPeople(ResourceArgs),
    StageTransitions(ResourceArgs),
}
impl ResourceCommands {
    fn parts(self) -> (&'static str, ResourceArgs) {
        match self {
            Self::Accounts(a) => ("accounts", a),
            Self::Tasks(a) => ("tasks", a),
            Self::Sessions(a) => ("sessions", a),
            Self::AccountNotes(a) => ("account-notes", a),
            Self::SessionNotes(a) => ("session-notes", a),
            Self::Comments(a) => ("comments", a),
            Self::Transcripts(a) => ("transcripts", a),
            Self::Resources(a) => ("resources", a),
            Self::TalkTracks(a) => ("talk-tracks", a),
            Self::People(a) => ("people", a),
            Self::AccountPeople(a) => ("account-people", a),
            Self::SessionPeople(a) => ("session-people", a),
            Self::StageTransitions(a) => ("stage-transitions", a),
        }
    }
}
#[derive(Args)]
struct ResourceArgs {
    #[command(subcommand)]
    command: ResourceCommand,
}
#[derive(Subcommand)]
enum ResourceCommand {
    /// List records. --all follows every page while preserving filters.
    List {
        #[arg(long, default_value_t = 100)]
        limit: usize,
        #[arg(long)]
        after: Option<String>,
        #[arg(long)]
        all: bool,
        #[arg(long)]
        q: Option<String>,
        #[arg(long)]
        account_id: Option<String>,
        #[arg(long)]
        session_id: Option<String>,
        #[arg(long)]
        person_id: Option<String>,
    },
    Get {
        id: String,
    },
    /// Create a record. BODY can be JSON, @file.json, or @- for stdin.
    Create {
        #[arg(long)]
        body: String,
        #[arg(long)]
        id: Option<String>,
    },
    /// Update only supplied fields, preserving the remaining record.
    Update {
        id: String,
        #[arg(long)]
        body: String,
    },
    /// Append text or Markdown to an account note without replacing its content.
    Append {
        id: String,
        /// Text to append, @file for a file, or @- for stdin.
        #[arg(
            long,
            required_unless_present = "markdown",
            conflicts_with = "markdown"
        )]
        text: Option<String>,
        /// Markdown to append as rich text, @file for a file, or @- for stdin.
        /// Requires a server supporting rich-content append.
        #[arg(long)]
        markdown: Option<String>,
    },
    /// Delete a record; --yes is required for unattended use.
    Delete {
        id: String,
        #[arg(long, required = true)]
        yes: bool,
    },
}
#[derive(Subcommand)]
enum WorkspaceCommand {
    List,
    Get {
        id: String,
    },
    Create {
        #[arg(long)]
        body: String,
    },
    Update {
        id: String,
        #[arg(long)]
        body: String,
    },
    Use {
        id: String,
    },
}
#[derive(Subcommand)]
enum AuthCommand {
    /// Sign in in your browser; optionally exchange a Google token from stdin.
    Login {
        #[arg(long)]
        google_token_stdin: bool,
        #[arg(long, default_value = "IDA CLI")]
        name: String,
        #[arg(long, value_delimiter = ',', default_value = "read,write")]
        scopes: Vec<String>,
        #[arg(long, default_value_t = 90)]
        days: i64,
    },
    /// Save an existing IDA API token read from stdin (never as a command argument).
    Import,
    Status,
    /// Revoke the saved token, then remove it locally. --local skips revocation.
    Logout {
        #[arg(long)]
        local: bool,
    },
}
#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    server: Option<String>,
    workspace: Option<String>,
    token: Option<String>,
    token_id: Option<String>,
}
#[derive(Debug)]
struct Failure {
    exit: i32,
    value: Value,
}
impl Failure {
    fn local(message: impl ToString) -> Self {
        Self {
            exit: 1,
            value: json!({"error":{"code":"cli_error","message":message.to_string()}}),
        }
    }
}
type Result<T> = std::result::Result<T, Failure>;
fn parse_pair(raw: &str) -> std::result::Result<(String, String), String> {
    raw.split_once('=')
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .ok_or_else(|| "Use key=value".into())
}
fn stdin_text() -> Result<String> {
    let mut text = String::new();
    std::io::stdin()
        .take(4 * 1024 * 1024)
        .read_to_string(&mut text)
        .map_err(Failure::local)?;
    Ok(text)
}
fn body(raw: &str) -> Result<Value> {
    let text = if raw == "@-" {
        stdin_text()?
    } else if let Some(path) = raw.strip_prefix('@') {
        std::fs::read_to_string(path).map_err(Failure::local)?
    } else {
        raw.into()
    };
    serde_json::from_str(&text).map_err(Failure::local)
}
// Markdown is a CLI convenience field; current servers already accept content.
fn note_body(resource: &str, mut value: Value) -> Result<Value> {
    if let Some(markdown) = value.get("markdown") {
        if !matches!(resource, "account-notes" | "session-notes" | "talk-tracks") {
            return Err(Failure::local(
                "markdown is supported for notes and talk-tracks only",
            ));
        }
        if value.get("text").is_some() || value.get("content").is_some() {
            return Err(Failure::local("Use only one of markdown, text, or content"));
        }
        let markdown = markdown
            .as_str()
            .ok_or_else(|| Failure::local("markdown must be a string"))?;
        let content = markdown::convert(markdown);
        value.as_object_mut().unwrap().remove("markdown");
        value["content"] = json!(content);
    }
    Ok(value)
}
fn text_input(raw: &str) -> Result<String> {
    if raw == "@-" {
        stdin_text()
    } else if let Some(path) = raw.strip_prefix('@') {
        std::fs::read_to_string(path).map_err(Failure::local)
    } else {
        Ok(raw.to_string())
    }
}
fn config_path(path: Option<PathBuf>) -> Result<PathBuf> {
    if let Some(path) = path {
        return Ok(path);
    }
    let root = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
        .ok_or_else(|| Failure::local("Set IDA_CONFIG to a config file path"))?;
    Ok(root.join("ida/config.json"))
}
fn load_config(path: &PathBuf) -> Result<Config> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(Failure::local),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Config::default()),
        Err(e) => Err(Failure::local(e)),
    }
}
fn save_config(path: &PathBuf, config: &Config) -> Result<()> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent).map_err(Failure::local)?;
    }
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut file = options.open(&temporary).map_err(Failure::local)?;
        file.write_all(&serde_json::to_vec_pretty(config).map_err(Failure::local)?)
            .map_err(Failure::local)?;
        file.sync_all().map_err(Failure::local)?;
        std::fs::rename(&temporary, path).map_err(Failure::local)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}
fn base_url(raw: &str) -> Result<url::Url> {
    let mut url = url::Url::parse(raw).map_err(Failure::local)?;
    let local = matches!(
        url.host_str(),
        Some("localhost" | "127.0.0.1" | "[::1]" | "::1")
    );
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        return Err(Failure::local(
            "Server must use HTTPS, except for loopback development servers",
        ));
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(Failure::local(
            "Server URL cannot include credentials, a query, or a fragment",
        ));
    }
    if url.path() != "/" && url.path() != "/api/v1" && url.path() != "/api/v1/" {
        return Err(Failure::local(
            "Server URL must be an origin or end with /api/v1",
        ));
    }
    url.set_path("/api/v1/");
    Ok(url)
}
fn endpoint(base: &url::Url, path: &str) -> Result<url::Url> {
    let path = path
        .strip_prefix("/api/v1/")
        .unwrap_or(path)
        .trim_start_matches('/');
    if path.is_empty()
        || path.contains(['?', '#', '\\', ':', '%'])
        || path.split('/').any(|s| s == ".." || s == ".")
    {
        return Err(Failure::local(
            "Use a relative API path; put query parameters in --query",
        ));
    }
    let mut url = base.clone();
    {
        let mut segments = url
            .path_segments_mut()
            .map_err(|_| Failure::local("Invalid server URL"))?;
        segments.pop_if_empty();
        for segment in path.split('/') {
            segments.push(segment);
        }
    }
    Ok(url)
}
fn resource_path(workspace: &str, name: &str, id: Option<&str>) -> Result<String> {
    if [workspace]
        .into_iter()
        .chain(id)
        .any(|s| s.is_empty() || s.contains(['/', '?', '#', '%', '\\']) || s == ".." || s == ".")
    {
        return Err(Failure::local("Invalid workspace or resource ID"));
    }
    Ok(format!(
        "workspaces/{workspace}/{name}{}",
        id.map(|id| format!("/{id}")).unwrap_or_default()
    ))
}
struct Client {
    http: reqwest::Client,
    base: url::Url,
    token: Option<String>,
    login_command: String,
}
impl Client {
    fn require_auth(&self) -> Result<()> {
        if self
            .token
            .as_deref()
            .is_some_and(|token| !token.trim().is_empty())
        {
            return Ok(());
        }
        Err(Failure {
            exit: 3,
            value: json!({"error":{
                "code":"not_authenticated",
                "message":format!("You are not signed in to {}. No credentials are configured for this server.", self.base.origin().ascii_serialization()),
                "server":self.base.origin().ascii_serialization(),
                "hint":format!("Run: {}. To use another environment, change --server to its URL. Login saves that server for future commands.", self.login_command)
            }}),
        })
    }

    fn api_failure(
        &self,
        status: u16,
        mut value: Value,
        path: &str,
        request_id: Option<&str>,
    ) -> Failure {
        // Older servers return {error: "code", message: "..."}.
        if let Some(code) = value.get("error").and_then(Value::as_str) {
            value = json!({"error":{"code":code,"message":value["message"]}});
        }
        if !value.get("error").is_some_and(Value::is_object) {
            value = json!({"error":{"code":"http_error","message":format!("Server returned HTTP {status}")}});
        }
        let server = self.base.origin().ascii_serialization();
        let error = &mut value["error"];
        error["server"] = json!(server);
        if error.get("request_id").is_none() {
            if let Some(id) = request_id {
                error["request_id"] = json!(id);
            }
        }
        if status == 404 && error["message"] == "Unknown API route" {
            error["code"] = json!("api_unavailable");
            error["message"] = json!(format!("The server at {server} does not expose {path}. It may be running an older version without the CLI API."));
            error["hint"] = json!("Deploy the updated API to this server, or use --server URL to select an environment where it is deployed. Signing in alone cannot add a missing API route.");
        } else if status == 401 {
            error["message"] = json!(if self.token.is_some() {
                format!("Your credentials for {server} were rejected. The token may be expired or revoked.")
            } else {
                format!("You are not signed in to {server}.")
            });
            error["hint"] = json!(format!("Run: {}. If IDA_API_TOKEN is set, update or unset it; it overrides saved credentials.", self.login_command));
        }
        Failure {
            exit: match status {
                401 => 3,
                403 => 4,
                404 => 5,
                409 => 6,
                429 => 7,
                _ => 1,
            },
            value,
        }
    }

    async fn send(
        &self,
        method: &str,
        path: &str,
        query: &[(String, String)],
        body: Option<Value>,
    ) -> Result<Value> {
        let url = endpoint(&self.base, path)?;
        let method = reqwest::Method::from_bytes(method.to_uppercase().as_bytes())
            .map_err(Failure::local)?;
        let mut request = self
            .http
            .request(method, url)
            .query(query)
            .header("accept", "application/json");
        if let Some(token) = &self.token {
            request = request.bearer_auth(token);
        }
        if let Some(body) = body {
            request = request.json(&body);
        }
        self.response(
            request
                .send()
                .await
                .map_err(|e| Failure::local(e.without_url()))?,
        )
        .await
    }
    async fn response(&self, response: reqwest::Response) -> Result<Value> {
        let status = response.status();
        let request_path = response.url().path().to_string();
        let request_id = response
            .headers()
            .get("x-request-id")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        if status.is_redirection() {
            return Ok(
                json!({"status":status.as_u16(),"redirect_url":response.headers().get("location").and_then(|v|v.to_str().ok())}),
            );
        }
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let text = response
            .text()
            .await
            .map_err(|e| Failure::local(e.without_url()))?;
        if status.is_success() && text.is_empty() {
            return Ok(json!({"status":status.as_u16()}));
        }
        if status.is_success()
            && !content_type.contains("json")
            && content_type.starts_with("text/")
        {
            return Ok(json!({"status":status.as_u16(),"content_type":content_type,"text":text}));
        }
        let value=serde_json::from_str(&text).unwrap_or_else(|_|json!({"error":{"code":"invalid_response","message":format!("Server returned non-JSON (HTTP {})",status.as_u16())}}));
        if !status.is_success() {
            return Err(self.api_failure(
                status.as_u16(),
                value,
                &request_path,
                request_id.as_deref(),
            ));
        }
        if value.pointer("/error/code") == Some(&json!("invalid_response")) {
            return Err(Failure { exit: 1, value });
        }
        Ok(value)
    }
}
fn login_command(base: &url::Url, config: Option<&PathBuf>) -> String {
    fn quote(value: &str) -> String {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
    let mut command = format!(
        "ida --server {}",
        quote(&base.origin().ascii_serialization())
    );
    if let Some(path) = config {
        command.push_str(&format!(" --config {}", quote(&path.to_string_lossy())));
    }
    format!("{command} auth login")
}

async fn execute(cli: Cli) -> Result<Value> {
    let requested_config = cli.config.clone();
    let path = config_path(cli.config)?;
    let mut config = load_config(&path)?;
    let raw_server = cli
        .server
        .or(config.server.clone())
        .unwrap_or_else(|| "http://localhost:3000".into());
    let base = base_url(&raw_server)?;
    // Never send a saved token to a different server selected by --server/env.
    let stored_origin = config.server.as_deref().map(base_url).transpose()?;
    let same_server = stored_origin
        .as_ref()
        .is_some_and(|url| url.origin() == base.origin());
    let saved_token = if same_server {
        config.token.clone()
    } else {
        None
    };
    let mut client = Client {
        http: reqwest::Client::builder()
            .timeout(Duration::from_secs(60))
            .connect_timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(Failure::local)?,
        login_command: login_command(&base, requested_config.as_ref()),
        base,
        token: std::env::var("IDA_API_TOKEN")
            .ok()
            .or(saved_token)
            .filter(|token| !token.trim().is_empty()),
    };
    if matches!(
        &cli.command,
        Command::Whoami
            | Command::Workspaces { .. }
            | Command::Resource(_)
            | Command::Auth {
                command: AuthCommand::Status
            }
    ) {
        client.require_auth()?;
    }
    let workspace = cli.workspace.or(if same_server {
        config.workspace.clone()
    } else {
        None
    });
    match cli.command {
        Command::Capabilities => client.send("GET", "capabilities", &[], None).await,
        Command::Schema => client.send("GET", "openapi.json", &[], None).await,
        Command::Whoami => client.send("GET", "me", &[], None).await,
        Command::Request {
            method,
            path,
            body: input,
            query,
            output,
        } => {
            if let Some(output) = output {
                let method = reqwest::Method::from_bytes(method.to_uppercase().as_bytes())
                    .map_err(Failure::local)?;
                let mut request = client
                    .http
                    .request(method, endpoint(&client.base, &path)?)
                    .query(&query);
                if let Some(token) = &client.token {
                    request = request.bearer_auth(token);
                }
                if let Some(input) = input {
                    request = request.json(&body(&input)?);
                }
                let response = request
                    .send()
                    .await
                    .map_err(|e| Failure::local(e.without_url()))?;
                if !response.status().is_success() {
                    return client.response(response).await;
                }
                let content_type = response
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("application/octet-stream")
                    .to_string();
                let bytes = response
                    .bytes()
                    .await
                    .map_err(|e| Failure::local(e.without_url()))?;
                std::fs::write(&output, &bytes).map_err(Failure::local)?;
                Ok(json!({"saved_to":output,"bytes":bytes.len(),"content_type":content_type}))
            } else {
                client
                    .send(
                        &method,
                        &path,
                        &query,
                        input.as_deref().map(body).transpose()?,
                    )
                    .await
            }
        }
        Command::Auth { command } => match command {
            AuthCommand::Login {
                google_token_stdin,
                name,
                scopes,
                days,
            } => {
                let value = if google_token_stdin {
                    client.token = Some(stdin_text()?.trim().to_string());
                    client
                        .send(
                            "POST",
                            "tokens",
                            &[],
                            Some(json!({"name":name,"scopes":scopes,"expires_in_days":days})),
                        )
                        .await?
                } else {
                    client.token = None;
                    let grant = client
                        .send(
                            "POST",
                            "auth/device",
                            &[],
                            Some(json!({"name":name,"scopes":scopes,"expires_in_days":days})),
                        )
                        .await?;
                    let verification = grant["verification_uri"]
                        .as_str()
                        .ok_or_else(|| Failure::local("Missing verification URL"))?;
                    let approval = client.base.join(verification).map_err(Failure::local)?;
                    if approval.origin() != client.base.origin()
                        || approval.path() != "/api/v1/auth/device/approve"
                    {
                        return Err(Failure::local("Server returned an invalid approval URL"));
                    }
                    eprintln!(
                        "Open {} and approve code {}",
                        approval,
                        grant["user_code"].as_str().unwrap_or("")
                    );
                    #[cfg(target_os = "macos")]
                    let opener = "open";
                    #[cfg(target_os = "windows")]
                    let opener = "explorer";
                    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
                    let opener = "xdg-open";
                    let _ = std::process::Command::new(opener)
                        .arg(approval.as_str())
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .spawn();
                    let start = std::time::Instant::now();
                    loop {
                        if start.elapsed() > Duration::from_secs(600) {
                            return Err(Failure::local(
                                "Browser approval timed out; run ida auth login again",
                            ));
                        }
                        tokio::time::sleep(Duration::from_secs(3)).await;
                        match client
                            .send(
                                "POST",
                                "auth/device/poll",
                                &[],
                                Some(json!({"device_code":grant["device_code"]})),
                            )
                            .await
                        {
                            Ok(value) => break value,
                            Err(failure)
                                if matches!(
                                    failure.value.pointer("/error/code").and_then(Value::as_str),
                                    Some("authorization_pending" | "slow_down")
                                ) => {}
                            Err(failure) => return Err(failure),
                        }
                    }
                };
                if !value
                    .pointer("/data/token")
                    .and_then(Value::as_str)
                    .is_some_and(|token| token.starts_with("ida_pat_"))
                    || value.pointer("/data/id").and_then(Value::as_str).is_none()
                {
                    return Err(Failure::local(
                        "Server did not return a valid IDA token grant",
                    ));
                }
                config.token = value
                    .pointer("/data/token")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                config.token_id = value
                    .pointer("/data/id")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                config.server = Some(raw_server);
                save_config(&path, &config)?;
                Ok(
                    json!({"authenticated":true,"token_id":config.token_id,"expires_at":value["data"]["expires_at"],"scopes":value["data"]["scopes"]}),
                )
            }
            AuthCommand::Import => {
                let token = stdin_text()?.trim().to_string();
                if !token.starts_with("ida_pat_") {
                    return Err(Failure::local("Expected an IDA personal API token"));
                }
                client.token = Some(token.clone());
                let user = client.send("GET", "me", &[], None).await?;
                if user["email"].as_str().is_none() {
                    return Err(Failure::local(
                        "Server did not return an authenticated IDA identity",
                    ));
                }
                config.token = Some(token);
                config.token_id = user
                    .pointer("/api_token/id")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                config.server = Some(raw_server);
                save_config(&path, &config)?;
                Ok(json!({"authenticated":true,"user":user}))
            }
            AuthCommand::Status => {
                let user = client.send("GET", "me", &[], None).await?;
                Ok(json!({"server":raw_server,"workspace":workspace,"user":user}))
            }
            AuthCommand::Logout { local } => {
                if !local {
                    let id=config.token_id.as_deref().ok_or_else(||Failure::local("Imported tokens have no locally known ID; revoke using ida request DELETE tokens/ID, then logout --local"))?;
                    client
                        .send("DELETE", &format!("tokens/{id}"), &[], None)
                        .await?;
                }
                config.token = None;
                config.token_id = None;
                save_config(&path, &config)?;
                Ok(json!({"authenticated":false,"revoked":!local}))
            }
        },
        Command::Workspaces { command } => match command {
            WorkspaceCommand::List => client.send("GET", "workspaces", &[], None).await,
            WorkspaceCommand::Get { id } => {
                client
                    .send("GET", &format!("workspaces/{id}"), &[], None)
                    .await
            }
            WorkspaceCommand::Create { body: input } => {
                client
                    .send("POST", "workspaces", &[], Some(body(&input)?))
                    .await
            }
            WorkspaceCommand::Update { id, body: input } => {
                client
                    .send(
                        "PATCH",
                        &format!("workspaces/{id}"),
                        &[],
                        Some(body(&input)?),
                    )
                    .await
            }
            WorkspaceCommand::Use { id } => {
                client
                    .send("GET", &format!("workspaces/{id}"), &[], None)
                    .await?;
                if !same_server {
                    config.token = None;
                    config.token_id = None;
                }
                config.server = Some(raw_server);
                config.workspace = Some(id.clone());
                save_config(&path, &config)?;
                Ok(json!({"workspace":id}))
            }
        },
        Command::Resource(resource) => {
            let (name, args) = resource.parts();
            let workspace = workspace.ok_or_else(|| {
                Failure::local("Set --workspace, IDA_WORKSPACE, or run ida workspaces use ID")
            })?;
            match args.command {
                ResourceCommand::Get { id } => {
                    client
                        .send(
                            "GET",
                            &resource_path(&workspace, name, Some(&id))?,
                            &[],
                            None,
                        )
                        .await
                }
                ResourceCommand::Create { body: input, id } => {
                    let mut value = note_body(name, body(&input)?)?;
                    if !value.is_object() {
                        return Err(Failure::local("Create body must be a JSON object"));
                    }
                    if let Some(id) = id {
                        value["id"] = json!(id);
                    }
                    client
                        .send(
                            "POST",
                            &resource_path(&workspace, name, None)?,
                            &[],
                            Some(value),
                        )
                        .await
                }
                ResourceCommand::Update { id, body: input } => {
                    client
                        .send(
                            "PATCH",
                            &resource_path(&workspace, name, Some(&id))?,
                            &[],
                            Some(note_body(name, body(&input)?)?),
                        )
                        .await
                }
                ResourceCommand::Append { id, text, markdown } => {
                    if name != "account-notes" {
                        return Err(Failure::local("append is supported for account-notes only"));
                    }
                    let is_markdown = markdown.is_some();
                    let text = text_input(markdown.as_deref().or(text.as_deref()).unwrap())?;
                    if text.trim().is_empty() {
                        return Err(Failure::local("Append text must not be empty"));
                    }
                    let path = resource_path(&workspace, name, Some(&id))?;
                    let current = client.send("GET", &path, &[], None).await?;
                    let expected_updated_at = current["data"]["updated_at"]
                        .as_i64()
                        .ok_or_else(|| Failure::local("Note has no updated_at version"))?;
                    let mut payload = json!({"expected_updated_at":expected_updated_at});
                    if is_markdown {
                        payload["content"] = json!(markdown::convert(&text));
                    } else {
                        payload["text"] = json!(text);
                    }
                    client
                        .send("POST", &format!("{path}/append"), &[], Some(payload))
                        .await
                }
                ResourceCommand::Delete { id, yes: _ } => {
                    client
                        .send(
                            "DELETE",
                            &resource_path(&workspace, name, Some(&id))?,
                            &[],
                            None,
                        )
                        .await
                }
                ResourceCommand::List {
                    limit,
                    after,
                    all,
                    q,
                    account_id,
                    session_id,
                    person_id,
                } => {
                    let mut query = vec![("limit".into(), limit.to_string())];
                    for (key, value) in [
                        ("after", after),
                        ("q", q),
                        ("account_id", account_id),
                        ("session_id", session_id),
                        ("person_id", person_id),
                    ] {
                        if let Some(value) = value {
                            query.push((key.into(), value));
                        }
                    }
                    let path = resource_path(&workspace, name, None)?;
                    let mut rows = Vec::new();
                    let mut cursors = std::collections::HashSet::new();
                    loop {
                        let value = client.send("GET", &path, &query, None).await?;
                        if !all {
                            return Ok(value);
                        }
                        let page = value["data"]
                            .as_array()
                            .ok_or_else(|| Failure::local("Invalid collection response"))?;
                        rows.extend_from_slice(page);
                        if value["has_more"] != true {
                            break;
                        }
                        let cursor = value["next_cursor"]
                            .as_str()
                            .ok_or_else(|| Failure::local("Server omitted pagination cursor"))?
                            .to_string();
                        if !cursors.insert(cursor.clone()) {
                            return Err(Failure::local("Server repeated a pagination cursor"));
                        }
                        query.retain(|(k, _)| k != "after");
                        query.push(("after".into(), cursor));
                    }
                    Ok(json!({"data":rows,"has_more":false,"next_cursor":null}))
                }
            }
        }
    }
}
#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    let pretty = cli.pretty;
    match execute(cli).await {
        Ok(value) => println!(
            "{}",
            if pretty {
                serde_json::to_string_pretty(&value).unwrap()
            } else {
                value.to_string()
            }
        ),
        Err(failure) => {
            eprintln!(
                "{}",
                if pretty {
                    serde_json::to_string_pretty(&failure.value).unwrap()
                } else {
                    failure.value.to_string()
                }
            );
            std::process::exit(failure.exit);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn client(token: Option<&str>) -> Client {
        let base = base_url("https://staging.example.com").unwrap();
        Client {
            http: reqwest::Client::new(),
            login_command: login_command(&base, Some(&PathBuf::from("/tmp/ida staging.json"))),
            base,
            token: token.map(str::to_string),
        }
    }

    #[test]
    fn missing_credentials_explain_server_and_preserve_login_profile() {
        let failure = client(None).require_auth().unwrap_err();
        assert_eq!(failure.exit, 3);
        assert_eq!(failure.value["error"]["code"], "not_authenticated");
        assert_eq!(
            failure.value["error"]["server"],
            "https://staging.example.com"
        );
        assert!(failure.value["error"]["hint"].as_str().unwrap()
            .contains("ida --server 'https://staging.example.com' --config '/tmp/ida staging.json' auth login"));
        assert!(client(Some("   ")).require_auth().is_err());
        assert!(client(Some("token")).require_auth().is_ok());
    }

    #[test]
    fn legacy_missing_route_is_distinct_from_missing_record() {
        let client = client(Some("secret-token"));
        let route = client.api_failure(
            404,
            json!({"error":"not_found","message":"Unknown API route"}),
            "/api/v1/workspaces",
            Some("request-123"),
        );
        assert_eq!(route.exit, 5);
        assert_eq!(route.value["error"]["code"], "api_unavailable");
        assert!(route.value["error"]["message"]
            .as_str()
            .unwrap()
            .contains("/api/v1/workspaces"));
        assert_eq!(route.value["error"]["request_id"], "request-123");
        assert!(!route.value.to_string().contains("secret-token"));
        let record = client.api_failure(404,
            json!({"error":{"code":"not_found","message":"Resource not found or not visible to you","request_id":"original"}}),
            "/api/v1/workspaces/missing", Some("header"));
        assert_eq!(record.value["error"]["code"], "not_found");
        assert_eq!(
            record.value["error"]["message"],
            "Resource not found or not visible to you"
        );
        assert_eq!(record.value["error"]["request_id"], "original");
    }

    #[test]
    fn rejected_token_gives_reauthentication_hint_without_losing_error_code() {
        let failure = client(Some("secret-token")).api_failure(401,
            json!({"error":{"code":"invalid_token","message":"Token expired, revoked, or invalid"}}),
            "/api/v1/me", None);
        assert_eq!(failure.exit, 3);
        assert_eq!(failure.value["error"]["code"], "invalid_token");
        assert!(failure.value["error"]["message"]
            .as_str()
            .unwrap()
            .contains("credentials for https://staging.example.com were rejected"));
        assert!(failure.value["error"]["hint"]
            .as_str()
            .unwrap()
            .contains("IDA_API_TOKEN"));
        assert!(!failure.value.to_string().contains("secret-token"));
    }

    #[test]
    fn cli_parses_agent_commands() {
        assert!(Cli::try_parse_from([
            "ida",
            "--workspace",
            "w",
            "tasks",
            "create",
            "--body",
            "{\"title\":\"Follow up\"}"
        ])
        .is_ok());
        assert!(
            Cli::try_parse_from(["ida", "account-notes", "append", "note-id", "--text", "@-"])
                .is_ok()
        );
        assert!(Cli::try_parse_from(["ida", "tasks", "delete", "a"]).is_err());
    }
    #[test]
    fn credentials_stay_on_server() {
        let base = base_url("https://example.com").unwrap();
        for path in ["https://evil.test/a", "../a", "%2e%2e/a", "me?token=x"] {
            assert!(endpoint(&base, path).is_err());
        }
        assert_eq!(
            endpoint(&base, "/api/v1/me").unwrap().as_str(),
            "https://example.com/api/v1/me"
        );
        assert!(base_url("http://evil.test").is_err());
    }
    #[test]
    fn body_supports_literal_json() {
        assert_eq!(body("{\"title\":\"Test\"}").unwrap()["title"], "Test");
    }
    #[test]
    fn markdown_body_normalizes_only_note_resources() {
        for name in ["account-notes", "session-notes", "talk-tracks"] {
            let body = note_body(
                name,
                json!({"title":"Keep", "markdown":"## Title\n\n**Bold**"}),
            )
            .unwrap();
            assert!(body.get("markdown").is_none());
            assert_eq!(body["title"], "Keep");
            let content: Value = serde_json::from_str(body["content"].as_str().unwrap()).unwrap();
            assert_eq!(content["root"]["children"][0]["type"], "heading");
        }
        assert!(note_body("tasks", json!({"markdown":"x"})).is_err());
        for field in ["text", "content"] {
            let mut body = json!({"markdown":"x"});
            body[field] = json!("y");
            assert!(note_body("account-notes", body).is_err());
        }
        assert!(note_body("account-notes", json!({"markdown":null})).is_err());
    }
    #[test]
    fn markdown_append_arguments_are_exclusive() {
        assert!(
            Cli::try_parse_from(["ida", "account-notes", "append", "n", "--markdown", "@-"])
                .is_ok()
        );
        assert!(Cli::try_parse_from(["ida", "account-notes", "append", "n"]).is_err());
        assert!(Cli::try_parse_from([
            "ida",
            "account-notes",
            "append",
            "n",
            "--text",
            "x",
            "--markdown",
            "y"
        ])
        .is_err());
    }
}
