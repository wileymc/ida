use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NoteCrdtFieldMeta {
    pub clock: i64,
    pub actor: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NoteCrdtState {
    #[serde(default = "default_version")]
    pub version: u8,
    #[serde(default)]
    pub fields: BTreeMap<String, NoteCrdtFieldMeta>,
}

fn default_version() -> u8 {
    1
}

impl Default for NoteCrdtState {
    fn default() -> Self {
        Self {
            version: default_version(),
            fields: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct MergeResult {
    pub values: BTreeMap<String, Value>,
    pub state_json: Option<String>,
    pub updated_at: i64,
}

fn parse_state(raw: Option<&str>) -> Option<NoteCrdtState> {
    raw.and_then(|value| serde_json::from_str::<NoteCrdtState>(value).ok())
}

/// Normalize a clock/timestamp value to unix seconds.
/// Values > 100_000_000_000 are assumed to be milliseconds and divided by 1000.
fn normalize_clock(value: i64) -> i64 {
    if value > 100_000_000_000 {
        value / 1000
    } else {
        value
    }
}

fn field_meta_or_fallback(
    state: Option<&NoteCrdtState>,
    field: &str,
    fallback_clock: i64,
    fallback_actor: &str,
) -> NoteCrdtFieldMeta {
    state
        .and_then(|value| value.fields.get(field).cloned())
        .unwrap_or_else(|| NoteCrdtFieldMeta {
            clock: fallback_clock,
            actor: fallback_actor.to_string(),
        })
}

fn compare_meta(left: &NoteCrdtFieldMeta, right: &NoteCrdtFieldMeta) -> std::cmp::Ordering {
    left.clock
        .cmp(&right.clock)
        .then_with(|| left.actor.cmp(&right.actor))
}

pub fn merge_fields(
    local_values: &BTreeMap<String, Value>,
    incoming_values: &BTreeMap<String, Value>,
    local_state_raw: Option<&str>,
    incoming_state_raw: Option<&str>,
    local_fallback_clock: i64,
    incoming_fallback_clock: i64,
    local_fallback_actor: &str,
    incoming_fallback_actor: &str,
) -> MergeResult {
    let local_state = parse_state(local_state_raw);
    let incoming_state = parse_state(incoming_state_raw);

    // Normalize fallback clocks to seconds defensively — callers should
    // already use seconds, but corrupted CRDT state can leak millis.
    let local_fallback_clock = normalize_clock(local_fallback_clock);
    let incoming_fallback_clock = normalize_clock(incoming_fallback_clock);

    let mut keys: BTreeSet<String> = local_values.keys().cloned().collect();
    keys.extend(incoming_values.keys().cloned());

    let mut merged_values = BTreeMap::new();
    let mut merged_state = NoteCrdtState::default();
    let mut max_clock = 0_i64;

    for key in keys {
        let mut local_meta = field_meta_or_fallback(
            local_state.as_ref(),
            &key,
            local_fallback_clock,
            local_fallback_actor,
        );
        local_meta.clock = normalize_clock(local_meta.clock);

        let mut incoming_meta = field_meta_or_fallback(
            incoming_state.as_ref(),
            &key,
            incoming_fallback_clock,
            incoming_fallback_actor,
        );
        incoming_meta.clock = normalize_clock(incoming_meta.clock);

        // Cloud/server data is authoritative on tie clocks so cross-device
        // same-second writes converge deterministically.
        let ordering = compare_meta(&incoming_meta, &local_meta);
        let winner_is_incoming = ordering.is_gt() || ordering.is_eq();
        let chosen_value = if winner_is_incoming {
            incoming_values
                .get(&key)
                .cloned()
                .or_else(|| local_values.get(&key).cloned())
                .unwrap_or(Value::Null)
        } else {
            local_values
                .get(&key)
                .cloned()
                .or_else(|| incoming_values.get(&key).cloned())
                .unwrap_or(Value::Null)
        };

        let merged_meta = if winner_is_incoming {
            incoming_meta
        } else {
            local_meta
        };
        max_clock = max_clock.max(merged_meta.clock);
        merged_state.fields.insert(key.clone(), merged_meta);
        merged_values.insert(key, chosen_value);
    }

    let state_json = serde_json::to_string(&merged_state).ok();
    let updated_at = max_clock
        .max(local_fallback_clock)
        .max(incoming_fallback_clock);

    MergeResult {
        values: merged_values,
        state_json,
        updated_at,
    }
}

pub fn bump_fields(
    existing_state_raw: Option<&str>,
    changed_fields: &[&str],
    actor: &str,
    now_clock: i64,
) -> Option<String> {
    let mut state = parse_state(existing_state_raw).unwrap_or_default();

    // Normalize any corrupted millis clocks in existing state before bumping
    for meta in state.fields.values_mut() {
        meta.clock = normalize_clock(meta.clock);
    }

    let mut next_clock = state
        .fields
        .values()
        .map(|meta| meta.clock)
        .max()
        .unwrap_or(0)
        .max(normalize_clock(now_clock));

    for field in changed_fields {
        next_clock += 1;
        state.fields.insert(
            (*field).to_string(),
            NoteCrdtFieldMeta {
                clock: next_clock,
                actor: actor.to_string(),
            },
        );
    }

    serde_json::to_string(&state).ok()
}
