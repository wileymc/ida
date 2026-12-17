use serde_json::{Map, Number, Value};
use sqlx::PgPool;
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::layer::{Context, Layer};

use crate::analytics::Analytics;

#[derive(Clone)]
pub struct ErrorAnalyticsLayer {
    pool: PgPool,
    server_version: String,
}

impl ErrorAnalyticsLayer {
    pub fn new(pool: PgPool, server_version: String) -> Self {
        Self {
            pool,
            server_version,
        }
    }
}

impl<S> Layer<S> for ErrorAnalyticsLayer
where
    S: Subscriber,
{
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let metadata = event.metadata();

        if *metadata.level() != Level::ERROR {
            return;
        }

        if !metadata.target().starts_with("ida_server") {
            return;
        }

        let mut visitor = ErrorFieldVisitor::default();
        event.record(&mut visitor);

        let mut event_data = visitor.fields;
        event_data
            .entry("error_type".to_string())
            .or_insert_with(|| Value::String(metadata.target().to_string()));
        event_data
            .entry("target".to_string())
            .or_insert_with(|| Value::String(metadata.target().to_string()));
        event_data
            .entry("span".to_string())
            .or_insert_with(|| Value::String(metadata.name().to_string()));
        event_data
            .entry("level".to_string())
            .or_insert_with(|| Value::String("error".to_string()));

        if let Some(message) = visitor.message {
            event_data
                .entry("message".to_string())
                .or_insert(Value::String(message));
        }

        let pool = self.pool.clone();
        let server_version = self.server_version.clone();

        tokio::spawn(async move {
            if let Err(err) = Analytics::track_event(
                &pool,
                "error",
                Some(Value::Object(event_data)),
                None,
                Some(&server_version),
            )
            .await
            {
                eprintln!(
                    "[WARN] Failed to persist tracing error analytics event: {}",
                    err
                );
            }
        });
    }
}

#[derive(Default)]
struct ErrorFieldVisitor {
    message: Option<String>,
    fields: Map<String, Value>,
}

impl Visit for ErrorFieldVisitor {
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            self.message = Some(value.to_string());
        }
        self.fields
            .insert(field.name().to_string(), Value::String(value.to_string()));
    }

    fn record_bool(&mut self, field: &Field, value: bool) {
        self.fields
            .insert(field.name().to_string(), Value::Bool(value));
    }

    fn record_i64(&mut self, field: &Field, value: i64) {
        self.fields
            .insert(field.name().to_string(), Value::Number(Number::from(value)));
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        self.fields
            .insert(field.name().to_string(), Value::Number(Number::from(value)));
    }

    fn record_f64(&mut self, field: &Field, value: f64) {
        if let Some(number) = Number::from_f64(value) {
            self.fields
                .insert(field.name().to_string(), Value::Number(number));
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        self.fields.insert(
            field.name().to_string(),
            Value::String(format!("{:?}", value)),
        );
    }
}
