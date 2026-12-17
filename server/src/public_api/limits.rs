use super::ApiError;
use axum::{
    extract::{ConnectInfo, Request},
    http::StatusCode,
    middleware::Next,
    response::{IntoResponse, Response},
};
use lru::LruCache;
use std::{
    net::SocketAddr,
    num::NonZeroUsize,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

static WINDOWS: LazyLock<Mutex<LruCache<String, (Instant, u32)>>> =
    LazyLock::new(|| Mutex::new(LruCache::new(NonZeroUsize::new(10000).unwrap())));
pub fn check(key: String, limit: u32) -> Result<(), ApiError> {
    let mut cache = WINDOWS.lock().map_err(ApiError::internal)?;
    let now = Instant::now();
    let (start, count) = cache
        .get(&key)
        .copied()
        .filter(|(start, _)| now.duration_since(*start) < Duration::from_secs(60))
        .unwrap_or((now, 0));
    if count >= limit {
        return Err(ApiError(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "API request limit reached; retry in 60 seconds".into(),
        ));
    }
    cache.put(key, (start, count + 1));
    Ok(())
}
pub async fn anonymous(request: Request, next: Next) -> Response {
    let path = request.uri().path();
    if !path.ends_with("/openapi.json") && !path.ends_with("/capabilities") {
        let address = request
            .extensions()
            .get::<ConnectInfo<SocketAddr>>()
            .map(|v| v.0.ip().to_string())
            .unwrap_or_else(|| "unknown".into());
        let peer = if std::env::var_os("FLY_APP_NAME").is_some() {
            request
                .headers()
                .get("fly-client-ip")
                .and_then(|v| v.to_str().ok())
                .unwrap_or(&address)
        } else {
            &address
        };
        let (bucket, limit) = if path.ends_with("/poll") {
            ("poll", 240)
        } else if path.ends_with("/auth/device") {
            ("device", 10)
        } else {
            ("api", 1200)
        };
        if let Err(error) = check(format!("{bucket}:{peer}"), limit) {
            return error.into_response();
        }
    }
    next.run(request).await
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_rate_window_rejects_excess() {
        let key = uuid::Uuid::new_v4().to_string();
        assert!(check(key.clone(), 1).is_ok());
        assert_eq!(check(key, 1).unwrap_err().0, StatusCode::TOO_MANY_REQUESTS);
    }
}
