use anyhow::Result;
use futures::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, LazyLock};
use tauri::Emitter;
use tokio::fs;
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{connect_async, tungstenite::protocol::Message};
use tracing::{debug, error, info, trace, warn};

use crate::audio::AudioSource;
use crate::proxy;
use crate::sessions::SessionDB;

// =============================================================================
// LOGGING STRUCTURE
// =============================================================================
//
// This module uses structured logging with specific targets for easy filtering:
//
// ## Targets:
// - `assemblyai::websocket` - All WebSocket message processing (receives, turns, errors)
// - `assemblyai::connection` - WebSocket connection establishment and teardown
// - Default target - Session management and audio streaming lifecycle
//
// ## Filter Examples:
// ```bash
// # Only AssemblyAI WebSocket messages
// RUST_LOG=assemblyai::websocket=trace
//
// # Only raw WebSocket messages (very verbose)
// RUST_LOG=assemblyai::websocket=trace
//
// # Only connection events
// RUST_LOG=assemblyai::connection=debug
//
// # All AssemblyAI logs
// RUST_LOG=assemblyai=debug
//
// # Everything at debug level
// RUST_LOG=debug
// ```
//
// ## Common Fields:
// - `speaker` - provider speaker label, such as "Speaker A"
// - `message_type` - AssemblyAI message type (Begin, Turn, Termination, error)
// - `turn_order` - Turn sequence number
// - `is_partial` - Whether turn is still in progress
// - `is_formatted` - Whether turn has punctuation/formatting
//
// =============================================================================

/// Word-level transcript data from AssemblyAI
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranscriptWord {
    pub text: String,
    pub start: u64,
    pub end: u64,
    pub confidence: f64,
    pub word_is_final: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
}

/// Transcript update types for streaming
#[derive(Debug, Clone, Serialize)]
pub struct TranscriptUpdate {
    pub text: String,
    pub is_partial: bool,
    pub speaker: String,
    pub turn_order: Option<u32>,
    pub words: Option<Vec<TranscriptWord>>,
    pub turn_is_formatted: bool, // true only for final formatted version with punctuation
    pub end_of_turn: bool,       // true when turn is complete (may not be formatted yet)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub utterance: Option<String>, // Finalized utterance text for pre-emptive generation (fastest signal)
}

#[derive(Debug, Clone, Serialize)]
pub struct SpeakerRevisionUpdate {
    pub revisions: Vec<SpeakerRevisionTurnUpdate>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SpeakerRevisionTurnUpdate {
    pub turn_order: u32,
    pub speaker: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub words: Option<Vec<SpeakerRevisionWord>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SpeakerRevisionWord {
    pub text: String,
    pub start: u64,
    pub end: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AssemblyAIAudioSource {
    Microphone,
    System,
    Mixed,
}

use futures::stream::SplitSink;
use tokio::net::TcpStream;
use tokio_tungstenite::MaybeTlsStream;
use tokio_tungstenite::WebSocketStream;

/// Shutdown signal for the AssemblyAI stream
type ShutdownSender = mpsc::UnboundedSender<()>;

/// Single AssemblyAI streaming connection for provider-side diarization.
struct AssemblyAIConnection {
    writer: Arc<Mutex<SplitSink<WebSocketStream<MaybeTlsStream<TcpStream>>, Message>>>,
    reader_task: tokio::task::JoinHandle<()>,
    shutdown_tx: ShutdownSender,
}

/// AssemblyAI streaming session state.
struct AssemblyAISession {
    connection: AssemblyAIConnection,
    created_at: std::time::Instant,
}

/// Global AssemblyAI streaming session
static ASSEMBLYAI_SESSION: Mutex<Option<AssemblyAISession>> = Mutex::const_new(None);

/// Lock to prevent concurrent session creation
static ASSEMBLYAI_CREATION_LOCK: Mutex<()> = Mutex::const_new(());

/// Flag to indicate cleanup is in progress
static ASSEMBLYAI_CLEANUP_IN_PROGRESS: Mutex<bool> = Mutex::const_new(false);

/// Session database and current session ID for saving transcripts
static SESSION_CONTEXT: Mutex<
    Option<(
        Arc<std::sync::Mutex<Option<SessionDB>>>,
        Arc<std::sync::Mutex<Option<String>>>,
    )>,
> = Mutex::const_new(None);

/// Track last saved final transcript metadata per provider speaker to avoid duplicate DB writes.
static LAST_SAVED_FINALS: LazyLock<
    Mutex<std::collections::HashMap<String, (Option<u32>, String)>>,
> = LazyLock::new(|| Mutex::const_new(std::collections::HashMap::new()));

/// Set session context for saving transcripts (accepts std::sync::Mutex from AppState)
#[allow(dead_code)]
pub async fn set_session_context_from_std(
    session_db: Arc<std::sync::Mutex<Option<SessionDB>>>,
    current_session_id: Arc<std::sync::Mutex<Option<String>>>,
) {
    let mut context = SESSION_CONTEXT.lock().await;
    *context = Some((session_db, current_session_id));
}

/// Save a transcript to the database if session context is available
async fn save_transcript_to_db(
    speaker: &str,
    text: &str,
    turn_order: Option<u32>,
    turn_is_formatted: bool,
    end_of_turn: bool,
) {
    let context = SESSION_CONTEXT.lock().await;
    if let Some((session_db, current_session_id)) = &*context {
        let session_id_opt = current_session_id.lock().ok().and_then(|g| g.clone());
        if let Some(session_id) = session_id_opt {
            if let Ok(db_guard) = session_db.lock() {
                if let Some(ref db) = *db_guard {
                    let result = if let Some(turn_order_value) = turn_order {
                        db.upsert_transcription_turn(
                            &session_id,
                            speaker.to_string(),
                            text.to_string(),
                            i64::from(turn_order_value),
                            turn_is_formatted,
                            end_of_turn,
                        )
                    } else {
                        db.save_transcription(&session_id, speaker.to_string(), text.to_string())
                    };

                    if let Err(e) = result {
                        error!(speaker = ?speaker, error = %e, "Failed to save transcript to database");
                    } else {
                        debug!(speaker = ?speaker, session_id = %session_id, "Saved transcript to database");
                    }
                }
            }
        }
    }
}

async fn revise_transcript_speaker_in_db(turn_order: u32, speaker: &str) {
    let context = SESSION_CONTEXT.lock().await;
    if let Some((session_db, current_session_id)) = &*context {
        let session_id_opt = current_session_id.lock().ok().and_then(|g| g.clone());
        if let Some(session_id) = session_id_opt {
            if let Ok(db_guard) = session_db.lock() {
                if let Some(ref db) = *db_guard {
                    if let Err(e) = db.update_transcription_turn_speaker(
                        &session_id,
                        i64::from(turn_order),
                        speaker.to_string(),
                    ) {
                        warn!(
                            turn_order,
                            speaker,
                            error = %e,
                            "Failed to apply AssemblyAI speaker revision to database"
                        );
                    }
                }
            }
        }
    }
}

async fn should_save_final_transcript(speaker: &str, turn_order: Option<u32>, text: &str) -> bool {
    let normalized = text.trim();
    if normalized.is_empty() {
        return false;
    }

    let mut last_saved = LAST_SAVED_FINALS.lock().await;
    if let Some((previous_turn_order, previous_text)) = last_saved.get(speaker) {
        // Same speaker + same turn order is a repeated final event from provider retries.
        if turn_order.is_some() && turn_order == *previous_turn_order {
            return false;
        }

        // If turn order is absent, skip exact text duplicate for this speaker.
        if turn_order.is_none()
            && previous_turn_order.is_none()
            && previous_text.eq_ignore_ascii_case(normalized)
        {
            return false;
        }
    }

    last_saved.insert(speaker.to_string(), (turn_order, normalized.to_string()));
    true
}

/// Checkpoint partial transcripts.
///
/// AssemblyAI persistence is now final-turn-only for clarity and to avoid duplicate or stale
/// writes from partial turn snapshots.
pub async fn checkpoint_partial_transcripts() {
    debug!("Partial checkpoint skipped (final-turn-only persistence)");
}

/// Stop the current AssemblyAI streaming session with optional app handle for events.
pub async fn stop_assemblyai_session_with_handle(app_handle: Option<tauri::AppHandle>) {
    info!("Stopping AssemblyAI session");

    // Checkpoint any pending partial transcripts before stopping
    checkpoint_partial_transcripts().await;

    // Reset duplicate-save guard for next session.
    LAST_SAVED_FINALS.lock().await.clear();

    // Emit cleanup started event
    if let Some(handle) = &app_handle {
        let _ = handle.emit("assemblyai-cleanup-started", ());
    }

    // Mark cleanup as in progress
    {
        let mut cleanup_flag = ASSEMBLYAI_CLEANUP_IN_PROGRESS.lock().await;
        *cleanup_flag = true;
    }

    // Take the session out of the global state
    let session_opt = {
        let mut session_guard = ASSEMBLYAI_SESSION.lock().await;
        session_guard.take()
    };

    let Some(session) = session_opt else {
        let mut cleanup_flag = ASSEMBLYAI_CLEANUP_IN_PROGRESS.lock().await;
        *cleanup_flag = false;
        if let Some(handle) = &app_handle {
            let _ = handle.emit("assemblyai-cleanup-finished", ());
        }
        debug!("No active session to stop");
        return;
    };

    let session_age = session.created_at.elapsed();
    debug!(session_age_ms = session_age.as_millis(), "Session age");
    info!("Stopping AssemblyAI streaming session");

    // Brief delay to let any in-flight audio sends complete
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;

    // Ask the server to flush the current turn before ending the session. Per
    // AssemblyAI v3, the client should keep reading until the Termination
    // message so the final Turn is not discarded.
    if let Ok(mut writer) = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        session.connection.writer.lock(),
    )
    .await
    {
        let _ = writer
            .send(Message::Text(r#"{"type":"ForceEndpoint"}"#.to_string()))
            .await;
        let _ = writer
            .send(Message::Text(r#"{"type":"Terminate"}"#.to_string()))
            .await;
        let _ = writer.flush().await;
        debug!("AssemblyAI terminate sent");
    } else {
        warn!("AssemblyAI writer lock timeout");
    }

    // Wait for the reader task to finish naturally after Termination. If the
    // server does not close in time, then signal shutdown and close locally.
    debug!("Waiting for AssemblyAI reader task to finish after termination...");
    let mut connection = session.connection;
    match tokio::time::timeout(
        std::time::Duration::from_secs(4),
        &mut connection.reader_task,
    )
    .await
    {
        Ok(Ok(())) => debug!("AssemblyAI reader task finished"),
        Ok(Err(e)) => warn!(error = ?e, "AssemblyAI reader task error"),
        Err(_) => {
            warn!("AssemblyAI reader task timeout; forcing local shutdown");
            let _ = connection.shutdown_tx.send(());

            if let Ok(mut writer) =
                tokio::time::timeout(std::time::Duration::from_secs(1), connection.writer.lock())
                    .await
            {
                let _ = writer.close().await;
            }

            match tokio::time::timeout(
                std::time::Duration::from_secs(1),
                &mut connection.reader_task,
            )
            .await
            {
                Ok(Ok(())) => debug!("AssemblyAI reader task finished after shutdown"),
                Ok(Err(e)) => warn!(error = ?e, "AssemblyAI reader task error after shutdown"),
                Err(_) => {
                    warn!("AssemblyAI reader task still running; aborting");
                    connection.reader_task.abort();
                }
            }
        }
    }

    // Clear cleanup flag
    {
        let mut cleanup_flag = ASSEMBLYAI_CLEANUP_IN_PROGRESS.lock().await;
        *cleanup_flag = false;
    }

    // Emit cleanup finished event
    if let Some(handle) = &app_handle {
        let _ = handle.emit("assemblyai-cleanup-finished", ());
    }

    info!("AssemblyAI session cleanup complete");
}

#[allow(dead_code)]
const MIN_SAMPLES_ASSEMBLYAI: usize = 8000; // 0.5s minimum for AssemblyAI batch (better for accuracy)
const MIN_SAMPLES_STREAMING: usize = 800; // 50ms minimum for AssemblyAI streaming (API requirement)
const DEFAULT_ASSEMBLYAI_SPEECH_MODEL: &str = "u3-rt-pro";
const DEFAULT_ASSEMBLYAI_MODE: &str = "min_latency";
const DEFAULT_ASSEMBLYAI_MIN_TURN_SILENCE_MS: &str = "100";
const DEFAULT_ASSEMBLYAI_MAX_TURN_SILENCE_MS: &str = "1000";
const DEFAULT_ASSEMBLYAI_CONTINUOUS_PARTIALS: &str = "true";
const DEFAULT_ASSEMBLYAI_INTERRUPTION_DELAY_MS: &str = "0";
const DEFAULT_ASSEMBLYAI_LANGUAGE_DETECTION: &str = "true";
const DEFAULT_ASSEMBLYAI_SPEAKER_LABELS: &str = "true";
const DEFAULT_ASSEMBLYAI_MAX_SPEAKERS: &str = "";
const SYSTEM_STREAMING_TARGET_RMS: f32 = 0.03;
const SYSTEM_STREAMING_TARGET_DEADBAND: f32 = 0.95;
const SYSTEM_STREAMING_MAX_GAIN: f32 = 8.0;
const SYSTEM_STREAMING_GAIN_RMS_FLOOR: f32 = 0.0001;

fn assemblyai_env_param(name: &str, default_value: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| default_value.to_string())
}

fn current_keyterms_prompt() -> String {
    crate::vocabulary::get_vocabulary_json_array()
}

/// Build AssemblyAI WebSocket query parameters for Universal-3 Pro Streaming.
fn build_assemblyai_params() -> Vec<(&'static str, String)> {
    // Get custom vocabulary terms as JSON array
    let vocab_json = current_keyterms_prompt();
    let speech_model = assemblyai_env_param(
        "IDA_ASSEMBLYAI_SPEECH_MODEL",
        DEFAULT_ASSEMBLYAI_SPEECH_MODEL,
    );
    let mode = assemblyai_env_param("IDA_ASSEMBLYAI_MODE", DEFAULT_ASSEMBLYAI_MODE);
    let min_turn_silence = assemblyai_env_param(
        "IDA_ASSEMBLYAI_MIN_TURN_SILENCE_MS",
        DEFAULT_ASSEMBLYAI_MIN_TURN_SILENCE_MS,
    );
    let max_turn_silence = assemblyai_env_param(
        "IDA_ASSEMBLYAI_MAX_TURN_SILENCE_MS",
        DEFAULT_ASSEMBLYAI_MAX_TURN_SILENCE_MS,
    );
    let continuous_partials = assemblyai_env_param(
        "IDA_ASSEMBLYAI_CONTINUOUS_PARTIALS",
        DEFAULT_ASSEMBLYAI_CONTINUOUS_PARTIALS,
    );
    let interruption_delay = assemblyai_env_param(
        "IDA_ASSEMBLYAI_INTERRUPTION_DELAY_MS",
        DEFAULT_ASSEMBLYAI_INTERRUPTION_DELAY_MS,
    );
    let language_detection = assemblyai_env_param(
        "IDA_ASSEMBLYAI_LANGUAGE_DETECTION",
        DEFAULT_ASSEMBLYAI_LANGUAGE_DETECTION,
    );
    let speaker_labels = assemblyai_env_param(
        "IDA_ASSEMBLYAI_SPEAKER_LABELS",
        DEFAULT_ASSEMBLYAI_SPEAKER_LABELS,
    );

    let mut params = vec![
        ("speech_model", speech_model),
        ("mode", mode),
        ("sample_rate", "16000".to_string()),
        ("encoding", "pcm_s16le".to_string()),
        ("min_turn_silence", min_turn_silence),
        ("max_turn_silence", max_turn_silence),
        ("continuous_partials", continuous_partials),
        ("interruption_delay", interruption_delay),
        ("language_detection", language_detection),
        ("speaker_labels", speaker_labels.clone()),
        ("keyterms_prompt", vocab_json),
    ];

    if speaker_labels.eq_ignore_ascii_case("true") {
        let max_speakers = assemblyai_env_param(
            "IDA_ASSEMBLYAI_MAX_SPEAKERS",
            DEFAULT_ASSEMBLYAI_MAX_SPEAKERS,
        );
        if !max_speakers.trim().is_empty() {
            params.push(("max_speakers", max_speakers));
        }
    }

    params
}

/// Push updated keyterms to any active v3 streams without reconnecting.
pub async fn update_assemblyai_keyterms_from_vocabulary() {
    let writer = {
        let session = ASSEMBLYAI_SESSION.lock().await;
        session
            .as_ref()
            .map(|session| Arc::clone(&session.connection.writer))
    };

    let Some(writer) = writer else {
        return;
    };

    let keyterms = serde_json::from_str::<Vec<String>>(&current_keyterms_prompt())
        .unwrap_or_else(|_| Vec::new());
    let message = match serde_json::to_string(&serde_json::json!({
        "type": "UpdateConfiguration",
        "keyterms_prompt": keyterms,
    })) {
        Ok(message) => message,
        Err(e) => {
            warn!(error = %e, "Failed to serialize AssemblyAI keyterms update");
            return;
        }
    };

    match tokio::time::timeout(std::time::Duration::from_secs(1), writer.lock()).await {
        Ok(mut writer) => {
            if let Err(e) = writer.send(Message::Text(message)).await {
                warn!(error = %e, "Failed to update AssemblyAI keyterms");
                return;
            }
            if let Err(e) = writer.flush().await {
                warn!(error = %e, "Failed to flush AssemblyAI keyterms update");
            }
        }
        Err(_) => warn!("Writer lock timeout while updating AssemblyAI keyterms"),
    };
}

/// Get temp audio directory in system temp folder to avoid triggering dev server rebuilds
fn get_temp_audio_dir() -> std::path::PathBuf {
    std::env::temp_dir().join("ida-audio")
}

/// Clean up temp audio directory on startup
pub async fn cleanup_temp_audio_dir() -> Result<()> {
    let temp_dir = get_temp_audio_dir();
    if fs::metadata(&temp_dir).await.is_ok() {
        // Remove all files in the directory
        let mut entries = fs::read_dir(&temp_dir).await?;
        while let Some(entry) = entries.next_entry().await? {
            let _ = fs::remove_file(entry.path()).await;
        }
    }
    Ok(())
}

fn normalize_system_streaming_audio(mut samples: Vec<f32>, rms: f32) -> (Vec<f32>, f32) {
    if rms < SYSTEM_STREAMING_GAIN_RMS_FLOOR
        || rms >= SYSTEM_STREAMING_TARGET_RMS * SYSTEM_STREAMING_TARGET_DEADBAND
    {
        return (samples, 1.0);
    }

    let gain = (SYSTEM_STREAMING_TARGET_RMS / rms)
        .min(SYSTEM_STREAMING_MAX_GAIN)
        .max(1.0);
    if !gain.is_finite() || gain <= 1.0 {
        return (samples, 1.0);
    }

    for sample in &mut samples {
        *sample = (*sample * gain).clamp(-1.0, 1.0);
    }

    (samples, gain)
}

pub fn prepare_audio_samples_for_assemblyai(samples: Vec<f32>, source: AudioSource) -> Vec<f32> {
    if source != AudioSource::System {
        return samples;
    }

    let rms = calculate_rms(&samples);
    normalize_system_streaming_audio(samples, rms).0
}

/// Send a chunk of audio samples to AssemblyAI's v3 streaming API.
pub async fn send_chunk_to_assemblyai_streaming(
    samples: Vec<f32>,
    source: AssemblyAIAudioSource,
    log_tx: Option<tokio::sync::mpsc::UnboundedSender<String>>,
    app_handle: Option<tauri::AppHandle>,
) -> Result<String> {
    send_chunk_to_assemblyai_stream(samples, source, log_tx, app_handle).await
}

fn format_provider_speaker_label(label: &str) -> String {
    let trimmed = label.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("UNKNOWN") {
        "Unknown Speaker".to_string()
    } else if trimmed.to_ascii_lowercase().starts_with("speaker ") {
        trimmed.to_string()
    } else {
        format!("Speaker {}", trimmed)
    }
}

fn speaker_from_provider_fields(
    speaker_label: Option<&str>,
    words: Option<&[TranscriptWord]>,
) -> String {
    if let Some(label) = speaker_label {
        return format_provider_speaker_label(label);
    }

    if let Some(words) = words {
        if let Some(label) = words
            .iter()
            .filter_map(|word| word.speaker.as_deref())
            .find(|label| !label.eq_ignore_ascii_case("UNKNOWN"))
        {
            return format_provider_speaker_label(label);
        }
    }

    "Unknown Speaker".to_string()
}

fn parse_transcript_words(data: &serde_json::Value) -> Option<Vec<TranscriptWord>> {
    let words_array = data["words"].as_array()?;
    Some(
        words_array
            .iter()
            .filter_map(|word| {
                Some(TranscriptWord {
                    text: word["text"].as_str()?.to_string(),
                    start: word["start"].as_u64()?,
                    end: word["end"].as_u64()?,
                    confidence: word["confidence"].as_f64().unwrap_or(0.0),
                    word_is_final: word["word_is_final"].as_bool().unwrap_or(false),
                    speaker: word["speaker"].as_str().map(|s| s.to_string()),
                })
            })
            .collect::<Vec<_>>(),
    )
}

fn parse_speaker_revision_words(revision: &serde_json::Value) -> Option<Vec<SpeakerRevisionWord>> {
    let words_array = revision["words"].as_array()?;
    Some(
        words_array
            .iter()
            .filter_map(|word| {
                Some(SpeakerRevisionWord {
                    text: word["text"].as_str()?.to_string(),
                    start: word["start"].as_u64()?,
                    end: word["end"].as_u64()?,
                    speaker: word["speaker"].as_str().map(|s| s.to_string()),
                })
            })
            .collect::<Vec<_>>(),
    )
}

/// Send a chunk of audio to AssemblyAI streaming session
async fn send_chunk_to_assemblyai_stream(
    samples: Vec<f32>,
    source: AssemblyAIAudioSource,
    log_tx: Option<tokio::sync::mpsc::UnboundedSender<String>>,
    app_handle: Option<tauri::AppHandle>,
) -> Result<String> {
    trace!(samples = samples.len(), source = ?source, "AssemblyAI send called");

    if samples.len() < MIN_SAMPLES_STREAMING {
        debug!(
            samples = samples.len(),
            min = MIN_SAMPLES_STREAMING,
            "Chunk too short for AssemblyAI, skipping"
        );
        return Ok(String::new());
    }

    // Ensure we have an active session
    trace!(source = ?source, "Ensuring AssemblyAI session exists");
    ensure_assemblyai_session(&log_tx, app_handle.clone()).await?;

    // Calculate RMS for logging (do not skip silence).
    // AssemblyAI turn detection relies on receiving silence frames; dropping them can
    // prevent end_of_turn from ever firing.
    let rms = calculate_rms(&samples);
    trace!(rms = %rms, source = ?source, "AssemblyAI chunk RMS");

    // MAX_SAMPLES_PER_CHUNK for 16kHz (50ms chunks)
    const MAX_SAMPLES_PER_CHUNK_16KHZ: usize = 800;

    // Split into chunks and send
    let mut offset = 0;
    while offset < samples.len() {
        let end = (offset + MAX_SAMPLES_PER_CHUNK_16KHZ).min(samples.len());
        let chunk = &samples[offset..end];

        // Convert samples to PCM16 bytes
        let pcm_data: Vec<u8> = chunk
            .iter()
            .flat_map(|&s| {
                let clamped = (s * i16::MAX as f32).clamp(i16::MIN as f32, i16::MAX as f32);
                let sample = clamped as i16;
                sample.to_le_bytes()
            })
            .collect();

        // Get the writer for the single AssemblyAI stream. Provider-side speaker labels
        // now determine transcript attribution.
        let writer_arc = {
            let session = ASSEMBLYAI_SESSION.lock().await;
            match session.as_ref() {
                Some(sess) => Arc::clone(&sess.connection.writer),
                None => return Ok(String::new()),
            }
        };

        // Send audio data
        let mut writer = writer_arc.lock().await;
        let chunk_num = (offset / MAX_SAMPLES_PER_CHUNK_16KHZ) + 1;
        let total_chunks =
            (samples.len() + MAX_SAMPLES_PER_CHUNK_16KHZ - 1) / MAX_SAMPLES_PER_CHUNK_16KHZ;
        trace!(source = ?source, bytes = pcm_data.len(), chunk = chunk_num, total = total_chunks, "Sending audio chunk");
        if let Err(e) = writer.send(Message::Binary(pcm_data.clone())).await {
            warn!(source = ?source, error = %e, "Send failed");
            return Ok(String::new());
        }

        // Flush immediately to prevent buffering/lag
        if let Err(e) = writer.flush().await {
            warn!(source = ?source, error = %e, "Flush failed");
        }
        trace!(source = ?source, chunk = chunk_num, "Chunk sent and flushed");

        drop(writer);
        offset = end;
    }

    // For AssemblyAI streaming, all transcripts are emitted via WebSocket events
    // We don't need to return anything here to avoid duplication
    // The reader task handles everything via the transcript-stream event
    Ok(String::new())
}

/// Create the AssemblyAI streaming connection.
async fn create_assemblyai_connection(
    token: &str,
    log_tx: &Option<mpsc::UnboundedSender<String>>,
    app_handle: Option<tauri::AppHandle>,
    ready_tx: oneshot::Sender<()>,
) -> Result<AssemblyAIConnection> {
    // Build query parameters for AssemblyAI v3 WebSocket
    let mut params = build_assemblyai_params();

    // Add token as query parameter for v3 API authentication
    params.push(("token", token.to_string()));

    let query_string = params
        .iter()
        .map(|(k, v)| {
            let encoded_value = urlencoding::encode(v);
            format!("{}={}", k, encoded_value)
        })
        .collect::<Vec<_>>()
        .join("&");

    let ws_url = format!("wss://streaming.assemblyai.com/v3/ws?{}", query_string);

    debug!(
        target: "assemblyai::connection",
        url = %ws_url,
        "Connecting to AssemblyAI WebSocket"
    );
    if let Some(tx) = log_tx {
        let _ = tx.send("🌐 Connecting to AssemblyAI streaming".to_string());
    }

    // Create request - v3 API uses token query parameter for authentication (already in URL)
    let request = ws_url.into_client_request()?;

    debug!(
        target: "assemblyai::connection",
        "Attempting to connect..."
    );
    let (ws_stream, response) = connect_async(request).await.map_err(|e| {
        error!(
            target: "assemblyai::connection",
            error = %e,
            "WebSocket connection failed"
        );
        if let Some(tx) = log_tx {
            let _ = tx.send(format!("❌ Failed to connect AssemblyAI stream: {}", e));
        }
        e
    })?;

    info!(
        target: "assemblyai::connection",
        status = ?response.status(),
        "WebSocket connected successfully"
    );
    if let Some(tx) = log_tx {
        let _ = tx.send(format!(
            "🔌 Connected AssemblyAI stream (status: {:?})",
            response.status()
        ));
    }

    let (writer, mut reader) = ws_stream.split();
    let log_tx_clone = log_tx.clone();
    let writer = Arc::new(Mutex::new(writer));

    // Create shutdown channel
    let (shutdown_tx, mut shutdown_rx) = mpsc::unbounded_channel::<()>();

    // Spawn reader task for this stream
    let reader_task = tokio::spawn(async move {
        debug!(
            target: "assemblyai::websocket",
            "WebSocket reader task started"
        );

        let mut ready_signaled = false;
        let mut ready_tx_opt = Some(ready_tx);
        let mut message_count = 0;

        loop {
            tokio::select! {
                // Check for shutdown signal
                _ = shutdown_rx.recv() => {
                    debug!(
                        target: "assemblyai::websocket",
                        "Shutdown signal received"
                    );
                    break;
                }

                // Process WebSocket messages
                msg_option = reader.next() => {
                    match msg_option {
                        Some(Ok(Message::Text(text))) => {
                            message_count += 1;

                            trace!(
                                target: "assemblyai::websocket",
                                message_num = message_count,
                                raw_message = %text,
                                "Received WebSocket message"
                            );

                            let Ok(data) = serde_json::from_str::<serde_json::Value>(&text) else {
                                warn!(
                                    target: "assemblyai::websocket",
                                    raw_text = %text,
                                    "Failed to parse JSON"
                                );
                                continue;
                            };

                            let Some(message_type) = data["type"].as_str() else {
                                warn!(
                                    target: "assemblyai::websocket",
                                    raw_json = %text,
                                    "Message has no 'type' field"
                                );
                                continue;
                            };

                            trace!(
                                target: "assemblyai::websocket",
                                message_type = message_type,
                                message_num = message_count,
                                "Processing message"
                            );

                            match message_type {
                                "Begin" => {
                                    let applied_model = data["configuration"]["model"]
                                        .as_str()
                                        .or_else(|| data["configuration"]["speech_model"].as_str());
                                    let applied_api_version =
                                        data["configuration"]["api_version"].as_str();
                                    let applied_mode = data["configuration"]["mode"].as_str();
                                    let applied_continuous_partials =
                                        data["configuration"]["continuous_partials"].as_bool();
                                    let applied_interruption_delay =
                                        data["configuration"]["interruption_delay"].as_u64();
                                    info!(
                                        target: "assemblyai::websocket",
                                        message_type = "Begin",
                                        applied_model = ?applied_model,
                                        applied_mode = ?applied_mode,
                                        applied_continuous_partials = ?applied_continuous_partials,
                                        applied_interruption_delay_ms = ?applied_interruption_delay,
                                        applied_api_version = ?applied_api_version,
                                        "AssemblyAI session started"
                                    );
                                    if !ready_signaled {
                                        if let Some(tx) = ready_tx_opt.take() {
                                            let _ = tx.send(());
                                            ready_signaled = true;
                                        }
                                    }
                                }
                                "SpeechStarted" => {
                                    let timestamp = data["timestamp"].as_u64();
                                    let confidence = data["confidence"].as_f64();
                                    trace!(
                                        target: "assemblyai::websocket",
                                        message_type = "SpeechStarted",
                                        timestamp = ?timestamp,
                                        confidence = ?confidence,
                                        "Speech detected"
                                    );
                                }
                                "Turn" => {
                                    let transcript =
                                        data["transcript"].as_str().unwrap_or("").to_string();
                                    let is_formatted =
                                        data["turn_is_formatted"].as_bool().unwrap_or(false);
                                    let end_of_turn =
                                        data["end_of_turn"].as_bool().unwrap_or(false);
                                    let turn_order =
                                        data["turn_order"].as_u64().map(|n| n as u32);
                                    let speaker_label =
                                        data["speaker_label"].as_str().map(|s| s.to_string());
                                    let utterance = data["utterance"]
                                        .as_str()
                                        .filter(|s| !s.is_empty())
                                        .map(|s| s.to_string());
                                    let words = parse_transcript_words(&data);

                                    let final_transcript = if transcript.is_empty() {
                                        let word_texts: Vec<String> = words
                                            .as_ref()
                                            .map(|words| {
                                                words
                                                    .iter()
                                                    .map(|word| word.text.clone())
                                                    .collect::<Vec<_>>()
                                            })
                                            .unwrap_or_default();
                                        if word_texts.is_empty() {
                                            String::new()
                                        } else {
                                            let built = word_texts.join(" ");
                                            trace!(
                                                target: "assemblyai::websocket",
                                                word_count = word_texts.len(),
                                                transcript = %built,
                                                "Built transcript from words"
                                            );
                                            built
                                        }
                                    } else {
                                        transcript
                                    };

                                    if final_transcript.trim().is_empty() {
                                        trace!(
                                            target: "assemblyai::websocket",
                                            message_type = "Turn",
                                            "Empty turn, skipping"
                                        );
                                        continue;
                                    }

                                    let speaker_name = speaker_from_provider_fields(
                                        speaker_label.as_deref(),
                                        words.as_deref(),
                                    );

                                    // Every message for a turn supersedes the previous one. For display,
                                    // keep the turn provisional until v3 marks it both ended and formatted.
                                    let turn_is_complete = end_of_turn && is_formatted;
                                    let is_partial = !turn_is_complete;

                                    let preview =
                                        final_transcript.chars().take(50).collect::<String>();
                                    let word_count = words.as_ref().map(|w| w.len()).unwrap_or(0);

                                    info!(
                                        target: "assemblyai::websocket",
                                        message_type = "Turn",
                                        turn_order = turn_order.unwrap_or(999),
                                        is_partial = is_partial,
                                        is_formatted = is_formatted,
                                        end_of_turn = end_of_turn,
                                        speaker = %speaker_name,
                                        speaker_label = ?speaker_label,
                                        word_count = word_count,
                                        transcript_preview = %preview,
                                        "Processing turn"
                                    );

                                    if end_of_turn {
                                        let normalized = final_transcript.trim();
                                        if is_hallucination(normalized)
                                            || has_excessive_repetition(normalized)
                                        {
                                            warn!(
                                                target: "assemblyai::websocket",
                                                turn_order = turn_order.unwrap_or(999),
                                                transcript = %normalized,
                                                "Filtered suspicious final turn"
                                            );
                                            continue;
                                        }
                                    }

                                    // Persist deterministic provider turns to DB by turn key.
                                    // This includes partials so the latest partial text is always
                                    // recoverable and can be replaced in place by the final.
                                    if let Some(turn_order_to_save) = turn_order {
                                        let text_to_save = final_transcript.clone();
                                        let speaker_to_save = speaker_name.clone();
                                        tokio::spawn(async move {
                                            save_transcript_to_db(
                                                &speaker_to_save,
                                                &text_to_save,
                                                Some(turn_order_to_save),
                                                is_formatted,
                                                end_of_turn,
                                            )
                                            .await;
                                        });
                                    }

                                    // For legacy/no-turn-order events, keep the previous final-only,
                                    // duplicate-filtered persistence behavior.
                                    if turn_order.is_none() && is_formatted && end_of_turn {
                                        info!(
                                            target: "assemblyai::websocket",
                                            turn_order = turn_order.unwrap_or(999),
                                            transcript = %final_transcript,
                                            "✅ Formatted final transcript"
                                        );

                                        if should_save_final_transcript(
                                            &speaker_name,
                                            turn_order,
                                            &final_transcript,
                                        )
                                        .await
                                        {
                                            let text_to_save = final_transcript.clone();
                                            let speaker_to_save = speaker_name.clone();
                                            tokio::spawn(async move {
                                                save_transcript_to_db(
                                                    &speaker_to_save,
                                                    &text_to_save,
                                                    None,
                                                    true,
                                                    true,
                                                )
                                                .await;
                                            });
                                        } else {
                                            debug!(
                                                target: "assemblyai::websocket",
                                                turn_order = turn_order.unwrap_or(999),
                                                "Skipped duplicate formatted final transcript save"
                                            );
                                        }
                                    }

                                    let update = TranscriptUpdate {
                                        text: final_transcript.clone(),
                                        is_partial,
                                        speaker: speaker_name.clone(),
                                        turn_order,
                                        words,
                                        turn_is_formatted: is_formatted,
                                        end_of_turn,
                                        speaker_label,
                                        utterance: utterance.clone(),
                                    };

                                    if utterance.is_some() {
                                        info!(
                                            target: "assemblyai::websocket",
                                            turn_order = turn_order.unwrap_or(999),
                                            utterance = ?utterance,
                                            "🎯 Utterance finalized - ready for fast recommendations"
                                        );
                                    }

                                    if let Some(handle) = &app_handle {
                                        let handle_clone = handle.clone();
                                        let update_clone = update.clone();
                                        tokio::spawn(async move {
                                            let _ = handle_clone.emit("transcript-stream", &update_clone);
                                        });
                                    }
                                }
                                "SpeakerRevision" => {
                                    let revisions = data["revisions"]
                                        .as_array()
                                        .map(|items| {
                                            items
                                                .iter()
                                                .filter_map(|revision| {
                                                    let turn_order =
                                                        revision["turn_order"].as_u64()? as u32;
                                                    let speaker_label = revision["speaker_label"]
                                                        .as_str()
                                                        .map(|s| s.to_string());
                                                    let words =
                                                        parse_speaker_revision_words(revision);
                                                    let speaker = speaker_label
                                                        .as_deref()
                                                        .map(format_provider_speaker_label)
                                                        .unwrap_or_else(|| {
                                                            words
                                                                .as_ref()
                                                                .and_then(|words| {
                                                                    words
                                                                        .iter()
                                                                        .filter_map(|word| {
                                                                            word.speaker.as_deref()
                                                                        })
                                                                        .find(|label| {
                                                                            !label.eq_ignore_ascii_case(
                                                                                "UNKNOWN",
                                                                            )
                                                                        })
                                                                        .map(format_provider_speaker_label)
                                                                })
                                                                .unwrap_or_else(|| {
                                                                    "Unknown Speaker".to_string()
                                                                })
                                                        });

                                                    Some(SpeakerRevisionTurnUpdate {
                                                        turn_order,
                                                        speaker,
                                                        speaker_label,
                                                        words,
                                                    })
                                                })
                                                .collect::<Vec<_>>()
                                        })
                                        .unwrap_or_default();

                                    info!(
                                        target: "assemblyai::websocket",
                                        message_type = "SpeakerRevision",
                                        revision_count = revisions.len(),
                                        "Received speaker-label revision"
                                    );

                                    for revision in &revisions {
                                        revise_transcript_speaker_in_db(
                                            revision.turn_order,
                                            &revision.speaker,
                                        )
                                        .await;
                                    }

                                    if !revisions.is_empty() {
                                        if let Some(handle) = &app_handle {
                                            let handle_clone = handle.clone();
                                            let update = SpeakerRevisionUpdate { revisions };
                                            tokio::spawn(async move {
                                                let _ = handle_clone
                                                    .emit("transcript-speaker-revision", &update);
                                            });
                                        }
                                    }
                                }
                                "Termination" => {
                                    warn!(
                                        target: "assemblyai::websocket",
                                        message_type = "Termination",
                                        "Session terminated by server"
                                    );
                                    if let Some(tx) = &log_tx_clone {
                                        let _ = tx.send("🛑 AssemblyAI stream terminated by server".to_string());
                                    }
                                    break;
                                }
                                "Error" | "error" => {
                                    let error_msg =
                                        data["error"].as_str().unwrap_or("Unknown error");
                                    error!(
                                        target: "assemblyai::websocket",
                                        message_type = "error",
                                        error = error_msg,
                                        raw_json = %text,
                                        "Error from server"
                                    );
                                    if let Some(tx) = &log_tx_clone {
                                        let _ = tx.send(format!("❌ AssemblyAI error: {}", error_msg));
                                    }
                                }
                                _ => {
                                    warn!(
                                        target: "assemblyai::websocket",
                                        message_type = message_type,
                                        raw_json = %text,
                                        "Unknown message type"
                                    );
                                }
                            }
                        }
                        Some(Ok(Message::Close(_))) => {
                            debug!(
                                target: "assemblyai::websocket",
                                "WebSocket closed by server"
                            );
                            break;
                        }
                        Some(Err(e)) => {
                            error!(
                                target: "assemblyai::websocket",
                                error = %e,
                                "WebSocket error"
                            );
                            break;
                        }
                        None => {
                            debug!(
                                target: "assemblyai::websocket",
                                "WebSocket stream ended"
                            );
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }

        debug!(
            target: "assemblyai::websocket",
            messages_processed = message_count,
            "WebSocket reader task exiting"
        );
    });

    Ok(AssemblyAIConnection {
        writer,
        reader_task,
        shutdown_tx,
    })
}

/// Ensure an AssemblyAI streaming session is active
async fn ensure_assemblyai_session(
    log_tx: &Option<mpsc::UnboundedSender<String>>,
    app_handle: Option<tauri::AppHandle>,
) -> Result<()> {
    // Quick check without lock
    {
        let session = ASSEMBLYAI_SESSION.lock().await;
        if session.is_some() {
            return Ok(());
        }
    }

    // Fresh session should not inherit save-dedupe state from a previous one.
    LAST_SAVED_FINALS.lock().await.clear();

    // Wait for any cleanup to complete
    let mut wait_count = 0;
    loop {
        let cleanup_in_progress = *ASSEMBLYAI_CLEANUP_IN_PROGRESS.lock().await;
        if !cleanup_in_progress {
            break;
        }
        wait_count += 1;
        debug!(
            wait_ms = wait_count * 100,
            "Waiting for previous session cleanup to complete..."
        );
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }

    // Add a minimum wait time between sessions to avoid AssemblyAI rate limits
    if wait_count > 0 {
        debug!("Cleanup complete, waiting additional 2s before creating new session...");
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    }

    // Acquire creation lock to prevent concurrent session creation
    let _creation_guard = ASSEMBLYAI_CREATION_LOCK.lock().await;

    // Double-check after acquiring lock
    {
        let session = ASSEMBLYAI_SESSION.lock().await;
        if session.is_some() {
            return Ok(());
        }
    }

    info!("Creating new AssemblyAI session...");

    // Get AssemblyAI token from proxy server (keeps API key secure on server)
    let token = match proxy::fetch_assemblyai_token(None).await {
        Ok(t) => {
            info!("Successfully fetched AssemblyAI token from proxy");
            t
        }
        Err(e) => {
            error!("Failed to fetch AssemblyAI token from proxy: {}", e);
            return Err(anyhow::anyhow!("Failed to get AssemblyAI token: {}", e));
        }
    };

    // Create readiness channel
    let (ready_tx, ready_rx) = oneshot::channel::<()>();

    debug!("Creating AssemblyAI stream...");
    let connection = create_assemblyai_connection(&token, log_tx, app_handle, ready_tx).await?;

    // Store session
    {
        let mut session = ASSEMBLYAI_SESSION.lock().await;
        *session = Some(AssemblyAISession {
            connection,
            created_at: std::time::Instant::now(),
        });
    }

    // Wait for stream to signal ready
    match tokio::time::timeout(std::time::Duration::from_secs(10), ready_rx).await {
        Ok(Ok(())) => {
            info!("AssemblyAI session ready");
            Ok(())
        }
        Ok(Err(_)) => Err(anyhow::anyhow!("Ready channel closed")),
        Err(_) => Err(anyhow::anyhow!("Session init timeout")),
    }
}

/// Calculate RMS (Root Mean Square) energy of audio samples to detect silence
fn calculate_rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }

    let sum_squares: f32 = samples.iter().map(|&s| s * s).sum();
    (sum_squares / samples.len() as f32).sqrt()
}

/// Detect excessive word repetition that indicates hallucination
fn has_excessive_repetition(text: &str) -> bool {
    let words: Vec<&str> = text.split_whitespace().collect();
    if words.len() < 3 {
        return false;
    }

    // Check for immediate repetition (word word word)
    for i in 0..words.len().saturating_sub(2) {
        let w1 = words[i].to_lowercase();
        let w2 = words[i + 1].to_lowercase();
        let w3 = words[i + 2].to_lowercase();

        // If same word repeated 3+ times in a row
        if w1 == w2 && w2 == w3 {
            return true;
        }
    }

    // Check for pattern repetition (phrase phrase phrase)
    if words.len() >= 6 {
        for i in 0..words.len().saturating_sub(5) {
            let phrase1 = format!("{} {}", words[i], words[i + 1]);
            let phrase2 = format!("{} {}", words[i + 2], words[i + 3]);
            let phrase3 = format!("{} {}", words[i + 4], words[i + 5]);

            if phrase1.to_lowercase() == phrase2.to_lowercase()
                && phrase2.to_lowercase() == phrase3.to_lowercase()
            {
                return true;
            }
        }
    }

    false
}

/// Detect common captioning artifacts when transcribing silence.
fn is_hallucination(text: &str) -> bool {
    let text_lower = text.to_lowercase();
    let text_trimmed = text.trim();

    // Filter out transcriptions that start or end with ellipsis (continuation artifacts)
    if text_trimmed.starts_with("...") || text_trimmed.starts_with("…") {
        return true;
    }
    if text_trimmed.ends_with("...") && text_trimmed.len() < 10 {
        return true;
    }

    // Common video/caption hallucinations
    let hallucinations = [
        "transcribed by otter.ai",
        "the ultimate parody site",
        "thank you for watching",
        "thanks for watching",
        "thank you",
        "thanks",
        "like and subscribe",
        "please subscribe",
        "subtitles by",
        "captions by",
        "music playing",
        "upbeat music",
        "[music]",
        "[applause]",
        "for more information visit",
        "visit our website",
        "you're welcome",
        "see you",
        "goodbye",
        "bye bye",
    ];

    // Filter out if it contains hallucination phrases
    if hallucinations
        .iter()
        .any(|&phrase| text_lower.contains(phrase))
    {
        return true;
    }

    // Filter out if the entire text (trimmed) exactly matches a hallucination
    // This catches "Thank you" with different casing but exact match
    if hallucinations
        .iter()
        .any(|&phrase| text_lower.trim() == phrase)
    {
        return true;
    }

    // Filter out URLs and website references
    if text_lower.contains("www.")
        || (text_lower.contains(".com")
            && (text_lower.contains("visit") || text_lower.contains("website")))
        || text_lower.contains("http://")
        || text_lower.contains("https://")
    {
        return true;
    }

    // Filter out very short transcriptions (likely noise)
    if text_trimmed.len() < 3 {
        return true;
    }

    // Filter out standalone "subscribe" or similar single words
    let single_word_hallucinations = ["subscribe", "like", "music", "you", "i", "a", "the"];
    if single_word_hallucinations.contains(&text_lower.trim()) {
        return true;
    }

    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn system_audio_normalization_boosts_quiet_chunks() {
        let samples = vec![0.004_f32; MIN_SAMPLES_STREAMING];
        let rms = calculate_rms(&samples);

        let (normalized, gain) = normalize_system_streaming_audio(samples, rms);
        let normalized_rms = calculate_rms(&normalized);

        assert!(gain > 1.0);
        assert!(gain <= SYSTEM_STREAMING_MAX_GAIN);
        assert!(normalized_rms > rms);
        assert!(normalized_rms <= SYSTEM_STREAMING_TARGET_RMS + 0.0001);
    }

    #[test]
    fn system_audio_normalization_leaves_silence_untouched() {
        let samples = vec![0.0_f32; MIN_SAMPLES_STREAMING];
        let rms = calculate_rms(&samples);

        let (normalized, gain) = normalize_system_streaming_audio(samples.clone(), rms);

        assert_eq!(gain, 1.0);
        assert_eq!(normalized, samples);
    }

    #[test]
    fn system_audio_normalization_does_not_boost_loud_chunks() {
        let samples = vec![SYSTEM_STREAMING_TARGET_RMS; MIN_SAMPLES_STREAMING];
        let rms = calculate_rms(&samples);

        let (normalized, gain) = normalize_system_streaming_audio(samples.clone(), rms);

        assert_eq!(gain, 1.0);
        assert_eq!(normalized, samples);
    }

    #[test]
    fn assemblyai_params_use_current_streaming_names() {
        let params = build_assemblyai_params();
        let get_param = |name: &str| {
            params
                .iter()
                .find_map(|(key, value)| (*key == name).then_some(value.as_str()))
        };

        assert_eq!(
            get_param("speech_model"),
            Some(DEFAULT_ASSEMBLYAI_SPEECH_MODEL)
        );
        assert_eq!(get_param("mode"), Some(DEFAULT_ASSEMBLYAI_MODE));
        assert_eq!(get_param("sample_rate"), Some("16000"));
        assert_eq!(get_param("encoding"), Some("pcm_s16le"));
        assert_eq!(
            get_param("min_turn_silence"),
            Some(DEFAULT_ASSEMBLYAI_MIN_TURN_SILENCE_MS)
        );
        assert_eq!(
            get_param("max_turn_silence"),
            Some(DEFAULT_ASSEMBLYAI_MAX_TURN_SILENCE_MS)
        );
        assert_eq!(
            get_param("continuous_partials"),
            Some(DEFAULT_ASSEMBLYAI_CONTINUOUS_PARTIALS)
        );
        assert_eq!(
            get_param("interruption_delay"),
            Some(DEFAULT_ASSEMBLYAI_INTERRUPTION_DELAY_MS)
        );
        assert_eq!(
            get_param("language_detection"),
            Some(DEFAULT_ASSEMBLYAI_LANGUAGE_DETECTION)
        );
        assert_eq!(
            get_param("speaker_labels"),
            Some(DEFAULT_ASSEMBLYAI_SPEAKER_LABELS)
        );
        assert!(get_param("max_speakers").is_none());
        assert!(get_param("format_turns").is_none());
        assert!(get_param("include_partial_turns").is_none());
        assert!(get_param("vad_threshold").is_none());
        assert!(get_param("end_of_turn_confidence_threshold").is_none());
        assert!(get_param("min_end_of_turn_silence_when_confident").is_none());
    }
}
