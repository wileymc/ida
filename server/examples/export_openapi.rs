//! Export without starting a server, connecting a database, or reading secrets.
fn main() {
    println!(
        "{}",
        serde_json::to_string_pretty(&ida_server::public_api::openapi_document()).unwrap()
    );
}
