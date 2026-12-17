//! # Dual-Source Audio Capture
//!
//! Clean separation of microphone and meeting app audio before provider transcription.
//! These local source tags are transport metadata only; AssemblyAI speaker labels are
//! the transcript speaker model.
//!
//! ## Key Principles
//!
//! ### 1. **Simple Source Separation**
//! - **Meeting Apps (ScreenCaptureKit)**: Captures application/system output.
//! - **Microphone (CPAL)**: Captures the default input device.
//!
//! ### 2. **Echo Guards**
//! - ScreenCaptureKit output is separate from microphone input by design.
//! - Lightweight correlation checks suppress obvious monitoring or speaker echo.
//!
//! ### 3. **Simple Voice Activity Detection**
//! Basic RMS + ZCR filtering removes silence and noise:
//! - RMS: Overall volume threshold
//! - ZCR: Distinguishes speech from tones/hum
//! - Fast and CPU-efficient

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{SampleFormat, StreamConfig};
use rubato::{
    Resampler, SincFixedIn, SincInterpolationParameters, SincInterpolationType, WindowFunction,
};
use std::any::TypeId;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc::Sender;
use tracing::{debug, trace};

const MIC_SPEECH_RMS_MIN: f32 = 0.0008;
const MIC_SPEECH_ZCR_MIN: f32 = 0.005;
const MIC_SPEECH_ZCR_MAX: f32 = 0.65;
const SYSTEM_SPEECH_RMS_MIN: f32 = 0.0015;
const SYSTEM_SPEECH_ZCR_MIN: f32 = 0.008;
const SYSTEM_SPEECH_ZCR_MAX: f32 = 0.65;
pub(crate) const SYSTEM_PROVIDER_RMS_FLOOR: f32 = 0.00025;
const SYSTEM_ECHO_ACTIVE_RMS_MIN: f32 = 0.005;

/// Get current timestamp in milliseconds
fn get_timestamp_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

fn send_audio_chunk_blocking(
    audio_tx: &Arc<Mutex<Sender<AudioChunk>>>,
    samples: Vec<f32>,
    source: AudioSource,
    timestamp_ms: u64,
) {
    if let Ok(tx) = audio_tx.lock() {
        if !tx.is_closed() {
            let chunk = AudioChunk {
                samples,
                source,
                timestamp_ms,
            };
            let _ = tx.blocking_send(chunk);
        }
    }
}

/// Shared state for detecting microphone monitoring and echo
pub(crate) struct EchoSuppressor {
    last_system_audio_time: Arc<AtomicU64>,
    last_system_audio_rms: Arc<Mutex<f32>>,
    last_system_spectral: Arc<Mutex<f32>>,
    last_system_samples: Arc<Mutex<Vec<f32>>>,
    last_mic_time: Arc<AtomicU64>,
    last_mic_rms: Arc<Mutex<f32>>,
    last_mic_spectral: Arc<Mutex<f32>>,
    last_mic_samples: Arc<Mutex<Vec<f32>>>,
    system_audio_active: Arc<AtomicBool>, // Is system audio active
}

impl EchoSuppressor {
    pub(crate) fn new() -> Self {
        Self {
            last_system_audio_time: Arc::new(AtomicU64::new(0)),
            last_system_audio_rms: Arc::new(Mutex::new(0.0)),
            last_system_spectral: Arc::new(Mutex::new(0.0)),
            last_system_samples: Arc::new(Mutex::new(Vec::new())),
            last_mic_time: Arc::new(AtomicU64::new(0)),
            last_mic_rms: Arc::new(Mutex::new(0.0)),
            last_mic_spectral: Arc::new(Mutex::new(0.0)),
            last_mic_samples: Arc::new(Mutex::new(Vec::new())),
            system_audio_active: Arc::new(AtomicBool::new(false)),
        }
    }

    pub(crate) fn update_mic_audio(
        &self,
        timestamp_ms: u64,
        metrics: &AudioMetrics,
        samples: &[f32],
    ) {
        self.last_mic_time.store(timestamp_ms, Ordering::Relaxed);
        if let Ok(mut last_rms) = self.last_mic_rms.lock() {
            *last_rms = metrics.rms;
        }
        if let Ok(mut last_spectral) = self.last_mic_spectral.lock() {
            *last_spectral = metrics.spectral_centroid;
        }
        if let Ok(mut last_samples) = self.last_mic_samples.lock() {
            // Keep only the most recent short window for correlation checks.
            let keep = samples.len().min(800);
            last_samples.clear();
            if keep > 0 {
                last_samples.extend_from_slice(&samples[samples.len() - keep..]);
            }
        }
    }

    pub(crate) fn update_system_audio(
        &self,
        timestamp_ms: u64,
        rms: f32,
        spectral_centroid: f32,
        samples: &[f32],
    ) {
        self.last_system_audio_time
            .store(timestamp_ms, Ordering::Relaxed);
        self.system_audio_active
            .store(rms > SYSTEM_ECHO_ACTIVE_RMS_MIN, Ordering::Relaxed);
        if let Ok(mut last_rms) = self.last_system_audio_rms.lock() {
            *last_rms = rms;
        }
        if let Ok(mut last_spectral) = self.last_system_spectral.lock() {
            *last_spectral = spectral_centroid;
        }
        if let Ok(mut last_samples) = self.last_system_samples.lock() {
            let keep = samples.len().min(800);
            last_samples.clear();
            if keep > 0 {
                last_samples.extend_from_slice(&samples[samples.len() - keep..]);
            }
        }
    }

    /// Check if system audio is actually microphone input being monitored
    /// (common with audio interfaces that have input monitoring enabled)
    pub(crate) fn is_system_audio_mic_monitoring(
        &self,
        system_timestamp_ms: u64,
        system_metrics: &AudioMetrics,
        system_samples: &[f32],
    ) -> bool {
        let last_mic_time = self.last_mic_time.load(Ordering::Relaxed);

        // Check if mic was extremely recently active.
        // True hardware monitoring is typically near real-time. Keep this window tight so
        // legitimate remote/system speech is not suppressed as monitored mic audio.
        let time_since_mic = system_timestamp_ms.saturating_sub(last_mic_time);
        if time_since_mic > 12 || last_mic_time == 0 {
            return false; // No recent mic activity
        }

        // Compare RMS, spectral, and sample correlation.
        // Require very strong similarity so we do not suppress valid remote speech.
        if let (Ok(last_mic_rms), Ok(last_mic_spectral), Ok(last_mic_samples)) = (
            self.last_mic_rms.lock(),
            self.last_mic_spectral.lock(),
            self.last_mic_samples.lock(),
        ) {
            if *last_mic_rms < 0.004 || system_metrics.rms < 0.004 {
                return false;
            }

            let rms_ratio = if *last_mic_rms > 0.0 {
                (system_metrics.rms / *last_mic_rms).max(*last_mic_rms / system_metrics.rms)
            } else {
                999.0
            };

            // Monitoring should be nearly identical in level and spectral shape. We require
            // strict similarity here to avoid mistaking remote/system speech for mic audio.
            if rms_ratio <= 1.03 {
                let spectral_diff = (system_metrics.spectral_centroid - *last_mic_spectral).abs();
                if spectral_diff <= 8.0 {
                    let corr = sample_correlation(system_samples, &last_mic_samples);
                    if corr >= 0.985 {
                        return true;
                    }
                }
            }
        }

        false
    }

    /// Check if mic audio should be suppressed because it's echo from speakers.
    /// This happens when system audio is active and the mic picks up speaker output.
    pub(crate) fn should_suppress_mic_echo(
        &self,
        mic_timestamp_ms: u64,
        mic_metrics: &AudioMetrics,
        mic_samples: &[f32],
    ) -> bool {
        let last_system_time = self.last_system_audio_time.load(Ordering::Relaxed);

        // If no system audio has been captured yet, allow mic
        if last_system_time == 0 {
            return false;
        }

        let time_since_system = mic_timestamp_ms.saturating_sub(last_system_time);

        // Suppress only when mic looks like a near-copy of very recent system audio.
        // This avoids blocking valid user speech while remote participants are talking.
        if time_since_system <= 700 {
            if let (Ok(last_system_rms), Ok(last_system_spectral), Ok(last_system_samples)) = (
                self.last_system_audio_rms.lock(),
                self.last_system_spectral.lock(),
                self.last_system_samples.lock(),
            ) {
                if *last_system_rms > 0.003 {
                    // Strong guard: when remote/system audio is active, reject mic chunks
                    // unless mic is clearly dominant. This prevents electrical loopback
                    // on some headsets from being treated as microphone speech.
                    let system_active = self.system_audio_active.load(Ordering::Relaxed);
                    if system_active {
                        let mic_dominant = mic_metrics.rms > (*last_system_rms * 1.45);
                        if !mic_dominant {
                            return true;
                        }
                    }

                    let rms_ratio = if *last_system_rms > 0.0 && mic_metrics.rms > 0.0 {
                        (mic_metrics.rms / *last_system_rms).max(*last_system_rms / mic_metrics.rms)
                    } else {
                        999.0
                    };
                    let spectral_diff =
                        (mic_metrics.spectral_centroid - *last_system_spectral).abs();
                    let corr = sample_correlation(&last_system_samples, mic_samples);

                    if rms_ratio <= 1.6 && spectral_diff <= 36.0 && corr >= 0.72 {
                        return true;
                    }
                }
            }
        }

        false
    }
}

fn sample_correlation(a: &[f32], b: &[f32]) -> f32 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }

    let len = a.len().min(b.len()).min(800);
    if len < 160 {
        return 0.0;
    }

    let a = &a[a.len() - len..];
    let b = &b[b.len() - len..];

    let mean_a = a.iter().sum::<f32>() / len as f32;
    let mean_b = b.iter().sum::<f32>() / len as f32;

    let mut num = 0.0_f32;
    let mut den_a = 0.0_f32;
    let mut den_b = 0.0_f32;

    for i in 0..len {
        let da = a[i] - mean_a;
        let db = b[i] - mean_b;
        num += da * db;
        den_a += da * da;
        den_b += db * db;
    }

    if den_a <= f32::EPSILON || den_b <= f32::EPSILON {
        return 0.0;
    }

    num / (den_a.sqrt() * den_b.sqrt())
}

#[cfg(target_os = "macos")]
mod macos_audio;

/// Represents the local source that produced an audio chunk before provider speaker labeling.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
pub enum AudioSource {
    Microphone,
    System,
}

/// An audio chunk with local source metadata.
#[derive(Clone, Debug)]
pub struct AudioChunk {
    pub samples: Vec<f32>,
    pub source: AudioSource,
    #[allow(dead_code)]
    pub timestamp_ms: u64,
}

/// Simple audio metrics for Voice Activity Detection
pub(crate) struct AudioMetrics {
    rms: f32,               // Root Mean Square (volume)
    zcr: f32,               // Zero Crossing Rate
    spectral_centroid: f32, // Frequency content indicator
}

impl AudioMetrics {
    pub(crate) fn analyze(samples: &[f32]) -> Self {
        if samples.is_empty() {
            return Self {
                rms: 0.0,
                zcr: 0.0,
                spectral_centroid: 0.0,
            };
        }

        // RMS - overall volume
        let sum_squares: f32 = samples.iter().map(|&s| s * s).sum();
        let rms = (sum_squares / samples.len() as f32).sqrt();

        // Zero Crossing Rate - distinguishes speech from tones/hum
        let mut zero_crossings = 0;
        for i in 1..samples.len() {
            if (samples[i] >= 0.0 && samples[i - 1] < 0.0)
                || (samples[i] < 0.0 && samples[i - 1] >= 0.0)
            {
                zero_crossings += 1;
            }
        }
        let zcr = zero_crossings as f32 / samples.len() as f32;

        // Calculate spectral centroid (simplified - measures frequency content)
        let mut weighted_sum = 0.0;
        let mut magnitude_sum = 0.0;
        for (i, &sample) in samples.iter().enumerate() {
            let magnitude = sample.abs();
            weighted_sum += (i as f32) * magnitude;
            magnitude_sum += magnitude;
        }
        let spectral_centroid = if magnitude_sum > 0.0 {
            weighted_sum / magnitude_sum
        } else {
            0.0
        };

        Self {
            rms,
            zcr,
            spectral_centroid,
        }
    }

    /// Simple speech detection based on volume and ZCR
    pub(crate) fn is_speech(&self, source: AudioSource) -> bool {
        match source {
            AudioSource::Microphone => {
                // Microphone: keep permissive enough for soft voices, but reject low-level noise.
                self.rms >= MIC_SPEECH_RMS_MIN
                    && self.rms <= 1.0
                    && self.zcr >= MIC_SPEECH_ZCR_MIN
                    && self.zcr <= MIC_SPEECH_ZCR_MAX
            }
            AudioSource::System => {
                // System audio often arrives quieter than the mic meter suggests.
                self.rms >= SYSTEM_SPEECH_RMS_MIN
                    && self.zcr >= SYSTEM_SPEECH_ZCR_MIN
                    && self.zcr <= SYSTEM_SPEECH_ZCR_MAX
            }
        }
    }

    pub(crate) fn should_stream_system_audio_to_provider(&self) -> bool {
        self.rms >= SYSTEM_PROVIDER_RMS_FLOOR
    }
}

/// Primary entry point for audio capture
/// Captures both system audio and microphone audio simultaneously.
///
/// **Clean Separation by Design:**
/// - System audio = Digital capture (ScreenCaptureKit) → Never contains your voice
/// - Microphone = Physical capture (CPAL) → Primarily your voice
/// - Separate channels = No mixing or echo cancellation needed
///
/// On macOS: uses ScreenCaptureKit for system audio and CPAL for microphone
/// Other platforms: uses microphone only
pub fn capture_audio(
    mic_tx: Sender<AudioChunk>,
    system_tx: Option<Sender<AudioChunk>>,
    should_stop: Arc<AtomicBool>,
    device_name: Arc<Mutex<String>>,
    audio_level: Arc<AtomicU32>,
) -> Result<(), String> {
    if let Ok(mut name) = device_name.lock() {
        *name = "System Audio + Microphone".to_string();
    }

    #[cfg(target_os = "macos")]
    {
        // eprintln!("[AUDIO] 🎵 Dual-stream capture (SEPARATE CHANNELS):");
        // eprintln!("[AUDIO]    • System Audio (digital) → AudioSource::System → Dedicated channel");
        // eprintln!("[AUDIO]    • Microphone (physical) → AudioSource::Microphone → Dedicated channel");
        // eprintln!("[AUDIO]    • No mixing, no echo suppression needed");

        let echo_suppressor = Arc::new(EchoSuppressor::new());

        // System audio capture thread (if channel provided)
        if let Some(system_channel) = system_tx {
            let should_stop_system = Arc::clone(&should_stop);
            let audio_level_system = Arc::clone(&audio_level);
            let echo_suppressor_system = Arc::clone(&echo_suppressor);
            let device_name_system = Arc::clone(&device_name);

            std::thread::spawn(move || {
                let result = macos_audio::capture_macos_system_audio(
                    system_channel,
                    should_stop_system,
                    audio_level_system,
                    echo_suppressor_system,
                );
                if let Err(e) = result {
                    eprintln!("[AUDIO] ❌ System audio failed: {}", e);

                    // In release builds stderr is often not visible. Surface this via the existing
                    // `device_name` status so it shows up in the UI and bug reports.
                    if let Ok(mut name) = device_name_system.lock() {
                        // Keep it short to avoid UI overflow.
                        let msg = e.to_string();
                        let short = msg.lines().next().unwrap_or("").trim();
                        if short.is_empty() {
                            *name = "Microphone only (system audio unavailable)".to_string();
                        } else {
                            *name = format!("Microphone only (system audio unavailable: {short})");
                        }
                    }
                }
            });
        }

        // Microphone capture
        capture_microphone_audio(mic_tx, should_stop, audio_level, echo_suppressor)?;
    }

    #[cfg(not(target_os = "macos"))]
    {
        // eprintln!("[AUDIO] 🎤 Microphone capture");
        let echo_suppressor = Arc::new(EchoSuppressor::new());
        capture_microphone_audio(mic_tx, should_stop, audio_level, echo_suppressor)?;
    }

    Ok(())
}

/// Capture audio from microphone.
fn capture_microphone_audio(
    audio_tx: Sender<AudioChunk>,
    should_stop: Arc<AtomicBool>,
    audio_level: Arc<AtomicU32>,
    echo_suppressor: Arc<EchoSuppressor>,
) -> Result<(), String> {
    let host = cpal::default_host();
    // eprintln!("[MIC] 🎤 Initializing microphone capture");

    let device = host
        .default_input_device()
        .ok_or("❌ No default input device found".to_string())?;

    if let Ok(name) = device.name() {
        // eprintln!("[MIC] ✓ Device: {}", name);
        let _ = name;
    }

    let cfg = device
        .default_input_config()
        .map_err(|_| "❌ Failed to get device config".to_string())?;
    // eprintln!(
    //     "[MIC] ✓ Config: {}Hz, {} channels, {:?}",
    //     cfg.sample_rate().0,
    //     cfg.channels(),
    //     cfg.sample_format()
    // );

    let config: StreamConfig = cfg.clone().into();
    let sample_format = cfg.sample_format();
    let tx_arc = Arc::new(Mutex::new(audio_tx));
    let err_fn = |err| {
        // eprintln!("[MIC] ❌ Stream error: {}", err);
        let _ = err;
    };

    match sample_format {
        SampleFormat::F32 => {
            run_stream::<f32>(
                &device,
                &config,
                tx_arc,
                should_stop,
                audio_level,
                echo_suppressor,
                err_fn,
            );
            Ok(())
        }
        SampleFormat::I16 => {
            run_stream::<i16>(
                &device,
                &config,
                tx_arc,
                should_stop,
                audio_level,
                echo_suppressor,
                err_fn,
            );
            Ok(())
        }
        SampleFormat::U16 => {
            run_stream::<u16>(
                &device,
                &config,
                tx_arc,
                should_stop,
                audio_level,
                echo_suppressor,
                err_fn,
            );
            Ok(())
        }
        s => Err(format!("Unsupported sample format: {:?}", s)),
    }
}

fn run_stream<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    tx_arc: Arc<Mutex<Sender<AudioChunk>>>,
    should_stop: Arc<AtomicBool>,
    audio_level: Arc<AtomicU32>,
    echo_suppressor: Arc<EchoSuppressor>,
    err_fn: impl Fn(cpal::StreamError) + Send + 'static,
) where
    T: cpal::SizedSample + Send + 'static,
{
    let input_rate = config.sample_rate.0 as usize;
    let target_rate = 16_000;
    let channels = config.channels as usize;

    // Use small chunks (50ms) for low latency to prevent holding words at pause boundaries
    let input_chunk_len = input_rate / 20; // Process every 50ms
    let output_chunk_len = 800; // Send 50ms chunks (800 samples at 16kHz) - minimum for AssemblyAI, maximum latency reduction

    // Low-latency sinc resampler
    let params = SincInterpolationParameters {
        sinc_len: 64,
        f_cutoff: 0.95,
        interpolation: SincInterpolationType::Linear,
        oversampling_factor: 32,
        window: WindowFunction::BlackmanHarris2,
    };

    let resampler = Arc::new(Mutex::new(
        SincFixedIn::<f32>::new(
            target_rate as f64 / input_rate as f64,
            2.0,
            params,
            input_chunk_len,
            1, // mono
        )
        .expect("❌ Failed to create resampler"),
    ));

    let input_buffer = Arc::new(Mutex::new(Vec::<f32>::new()));
    let resampled_buffer = Arc::new(Mutex::new(Vec::<f32>::new()));
    let should_stop_check = Arc::clone(&should_stop);
    let mic_was_speaking = Arc::new(AtomicBool::new(false));
    let mic_silence_tail_remaining = Arc::new(AtomicU32::new(0));

    // Build input stream with echo cancellation
    let stream = device
        .build_input_stream(
            config,
            {
                let resampler = Arc::clone(&resampler);
                let input_buffer = Arc::clone(&input_buffer);
                let resampled_buffer = Arc::clone(&resampled_buffer);
                let tx_arc = Arc::clone(&tx_arc);
                let audio_level = Arc::clone(&audio_level);
                let should_stop = Arc::clone(&should_stop);
                let echo_suppressor = Arc::clone(&echo_suppressor);
                let mic_was_speaking = Arc::clone(&mic_was_speaking);
                let mic_silence_tail_remaining = Arc::clone(&mic_silence_tail_remaining);

                move |data: &[T], _| {
                    // Accumulate PCM samples and downmix to mono
                    let mut input_buf = match input_buffer.lock() {
                        Ok(b) => b,
                        Err(_) => return,
                    };

                    let mut sum_squares = 0.0_f32;
                    let mut sample_count = 0;

                    for frame in data.chunks(channels) {
                        let mono =
                            frame.iter().map(|&s| to_f32_sample(s)).sum::<f32>() / channels as f32;
                        input_buf.push(mono);
                        sum_squares += mono * mono;
                        sample_count += 1;
                    }

                    // Update audio level meter (use max to avoid flickering with dual streams)
                    if sample_count > 0 {
                        let rms = (sum_squares / sample_count as f32).sqrt();
                        let level = if rms > 0.0001 {
                            let db = 20.0 * rms.log10();
                            let normalized = ((db + 80.0) / 80.0).clamp(0.0, 1.0);
                            (normalized * 100.0) as u32
                        } else {
                            0
                        };
                        // Use fetch_max to prevent flickering when dual streams are active
                        audio_level.fetch_max(level, Ordering::Relaxed);
                    }

                    // Process when we have enough samples
                    if input_buf.len() >= input_chunk_len {
                        let frames_to_process = input_buf.drain(..).collect::<Vec<_>>();
                        drop(input_buf);

                        if let Ok(mut rs) = resampler.lock() {
                            if let Ok(resampled_frames) = rs.process(&[frames_to_process], None) {
                                for chunk in resampled_frames {
                                    if !chunk.is_empty() {
                                        if let Ok(mut out_buf) = resampled_buffer.lock() {
                                            out_buf.extend(chunk);
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Send accumulated audio chunks
                    // Send when we have enough samples OR timeout (to prevent holding partial chunks)
                    if let Ok(mut out_buf) = resampled_buffer.lock() {
                        // Send if we have a full chunk OR if we have at least 800 samples (50ms minimum)
                        let should_send = out_buf.len() >= output_chunk_len ||
                                         (out_buf.len() >= 800 && out_buf.len() < output_chunk_len);

                        if should_send {
                            let samples_to_send = if out_buf.len() >= output_chunk_len {
                                output_chunk_len
                            } else {
                                out_buf.len()
                            };
                            let audio_samples = out_buf.drain(..samples_to_send).collect::<Vec<_>>();
                            let capturing = should_stop.load(Ordering::Relaxed);

                            // Skip if not capturing
                            if !capturing {
                                return;
                            }

                            drop(out_buf);

                            // Simple VAD check
                            let metrics = AudioMetrics::analyze(&audio_samples);
                            trace!(target: "audio::microphone", rms = %metrics.rms, zcr = %metrics.zcr, is_speech = metrics.is_speech(AudioSource::Microphone), "Audio metrics");
                            if !metrics.is_speech(AudioSource::Microphone) {
                                let was_speaking =
                                    mic_was_speaking.swap(false, Ordering::Relaxed);
                                if was_speaking {
                                    mic_silence_tail_remaining.store(6, Ordering::Relaxed);
                                }

                                let remaining =
                                    mic_silence_tail_remaining.load(Ordering::Relaxed);
                                if remaining > 0 {
                                    mic_silence_tail_remaining
                                        .store(remaining.saturating_sub(1), Ordering::Relaxed);
                                    trace!(
                                        target: "audio::microphone",
                                        samples = audio_samples.len(),
                                        "Sending mic silence tail"
                                    );
                                    send_audio_chunk_blocking(
                                        &tx_arc,
                                        vec![0.0; audio_samples.len()],
                                        AudioSource::Microphone,
                                        get_timestamp_ms(),
                                    );
                                }
                                return;
                            }

                            let timestamp_ms = get_timestamp_ms();

                            // Update echo suppressor with mic info
                            echo_suppressor.update_mic_audio(timestamp_ms, &metrics, &audio_samples);

                            // Check if this is echo from speakers (system audio picked up by mic).
                            if echo_suppressor.should_suppress_mic_echo(
                                timestamp_ms,
                                &metrics,
                                &audio_samples,
                            ) {
                                let was_speaking =
                                    mic_was_speaking.swap(false, Ordering::Relaxed);
                                if was_speaking {
                                    mic_silence_tail_remaining.store(6, Ordering::Relaxed);
                                }

                                let remaining =
                                    mic_silence_tail_remaining.load(Ordering::Relaxed);
                                if remaining > 0 {
                                    mic_silence_tail_remaining
                                        .store(remaining.saturating_sub(1), Ordering::Relaxed);
                                    trace!(
                                        target: "audio::microphone",
                                        samples = audio_samples.len(),
                                        "Sending mic silence tail after echo suppression"
                                    );
                                    send_audio_chunk_blocking(
                                        &tx_arc,
                                        vec![0.0; audio_samples.len()],
                                        AudioSource::Microphone,
                                        timestamp_ms,
                                    );
                                }
                                return; // Skip - it's echo from speakers
                            }

                            mic_was_speaking.store(true, Ordering::Relaxed);
                            mic_silence_tail_remaining.store(0, Ordering::Relaxed);

                            // Send microphone audio
                            trace!(target: "audio::microphone", rms = %metrics.rms, samples = audio_samples.len(), "Sending microphone audio chunk");
                            send_audio_chunk_blocking(
                                &tx_arc,
                                audio_samples,
                                AudioSource::Microphone,
                                timestamp_ms,
                            );
                        }
                    }
                }
            },
            err_fn,
            None,
        )
        .expect("❌ Failed to build input stream");

    stream.play().expect("❌ Failed to start input stream");
    // eprintln!("[MIC] ✓ Stream started");

    // Keep alive and manage pause/resume
    let _was_capturing = true;
    loop {
        std::thread::sleep(std::time::Duration::from_millis(100));

        if tx_arc.lock().map(|tx| tx.is_closed()).unwrap_or(true) {
            break;
        }

        let is_capturing = should_stop_check.load(Ordering::Relaxed);

        // Exit loop when capturing stops to allow clean restart
        if !is_capturing {
            debug!("Mic capture: is_capturing=false, exiting to allow restart");

            // Pause stream first
            let _ = stream.pause();

            // Flush any remaining buffered audio to transcription before stopping
            if let Ok(mut out_buf) = resampled_buffer.lock() {
                if !out_buf.is_empty() {
                    let remaining_samples: Vec<f32> = out_buf.drain(..).collect();

                    // Check if it's speech before sending
                    let metrics = AudioMetrics::analyze(&remaining_samples);
                    if metrics.is_speech(AudioSource::Microphone) {
                        let timestamp_ms = get_timestamp_ms();
                        send_audio_chunk_blocking(
                            &tx_arc,
                            remaining_samples,
                            AudioSource::Microphone,
                            timestamp_ms,
                        );
                    }
                }
            }

            if mic_was_speaking.swap(false, Ordering::Relaxed)
                || mic_silence_tail_remaining.load(Ordering::Relaxed) > 0
            {
                for _ in 0..6 {
                    send_audio_chunk_blocking(
                        &tx_arc,
                        vec![0.0; output_chunk_len],
                        AudioSource::Microphone,
                        get_timestamp_ms(),
                    );
                }
                mic_silence_tail_remaining.store(0, Ordering::Relaxed);
            }

            // Clear input buffer
            if let Ok(mut buf) = input_buffer.lock() {
                buf.clear();
            }

            break; // Exit to allow new capture session
        }
    }

    debug!("Mic capture stream stopped and released");
    drop(stream);
} // --- Helper: convert CPAL sample types safely to f32 ---
fn to_f32_sample<T: cpal::SizedSample + 'static>(sample: T) -> f32 {
    if TypeId::of::<T>() == TypeId::of::<f32>() {
        unsafe { *(std::ptr::addr_of!(sample) as *const f32) }
    } else if TypeId::of::<T>() == TypeId::of::<i16>() {
        let s = unsafe { *(std::ptr::addr_of!(sample) as *const i16) };
        s as f32 / i16::MAX as f32
    } else if TypeId::of::<T>() == TypeId::of::<u16>() {
        let s = unsafe { *(std::ptr::addr_of!(sample) as *const u16) };
        (s as f32 / u16::MAX as f32) * 2.0 - 1.0
    } else {
        0.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine_wave(rms: f32, samples: usize) -> Vec<f32> {
        let amplitude = rms * 2.0_f32.sqrt();
        (0..samples)
            .map(|i| {
                let phase = 2.0 * std::f32::consts::PI * 1_000.0 * i as f32 / 16_000.0;
                amplitude * phase.sin()
            })
            .collect()
    }

    #[test]
    fn system_speech_vad_accepts_quiet_call_audio() {
        let samples = sine_wave(0.002, 800);
        let metrics = AudioMetrics::analyze(&samples);

        assert!(
            metrics.is_speech(AudioSource::System),
            "expected low-level system speech to pass; rms={}, zcr={}",
            metrics.rms,
            metrics.zcr
        );
    }

    #[test]
    fn system_speech_vad_rejects_very_low_noise_floor() {
        let samples = sine_wave(0.0005, 800);
        let metrics = AudioMetrics::analyze(&samples);

        assert!(!metrics.is_speech(AudioSource::System));
    }

    #[test]
    fn system_provider_gate_allows_sub_speech_audio_for_assemblyai_vad() {
        let samples = sine_wave(0.0005, 800);
        let metrics = AudioMetrics::analyze(&samples);

        assert!(!metrics.is_speech(AudioSource::System));
        assert!(metrics.should_stream_system_audio_to_provider());
    }
}
