use core_media_rs::cm_sample_buffer::CMSampleBuffer;
use rubato::{
    Resampler, SincFixedIn, SincInterpolationParameters, SincInterpolationType, WindowFunction,
};
use screencapturekit::{
    shareable_content::SCShareableContent,
    stream::{
        configuration::SCStreamConfiguration, content_filter::SCContentFilter,
        output_trait::SCStreamOutputTrait, output_type::SCStreamOutputType, SCStream,
    },
};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc::Sender;
use tracing::{debug, info, trace};

use crate::audio::{AudioChunk, AudioMetrics, AudioSource};

/// Get current timestamp in milliseconds
fn get_timestamp_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

fn try_send_audio_chunk(audio_tx: &Arc<Mutex<Sender<AudioChunk>>>, chunk: AudioChunk) {
    let Ok(tx) = audio_tx.lock() else {
        return;
    };

    if tx.is_closed() {
        return;
    }

    if let Err(err) = tx.try_send(chunk) {
        match err {
            tokio::sync::mpsc::error::TrySendError::Full(_) => {
                trace!("Dropping system audio chunk because channel is full");
            }
            tokio::sync::mpsc::error::TrySendError::Closed(_) => {
                trace!("Dropping system audio chunk because channel is closed");
            }
        }
    }
}

struct AudioStreamOutput {
    audio_tx: Arc<Mutex<Sender<AudioChunk>>>,
    should_stop: Arc<AtomicBool>,
    audio_level: Arc<AtomicU32>,
    echo_suppressor: Arc<crate::audio::EchoSuppressor>,
    // Buffers for resampling
    input_buffer: Arc<Mutex<Vec<f32>>>,
    resampled_buffer: Arc<Mutex<Vec<f32>>>,
    resampler: Arc<Mutex<SincFixedIn<f32>>>,
    target_chunk_size: usize,
    input_chunk_len: usize,
    was_capturing: Arc<AtomicBool>, // Track state changes to clear buffers
    was_speaking: Arc<AtomicBool>,  // Track speech to send a silence tail for end_of_turn
    silence_tail_remaining: Arc<AtomicU32>, // Remaining silence chunks to send after speech ends
}

impl SCStreamOutputTrait for AudioStreamOutput {
    fn did_output_sample_buffer(&self, sample_buffer: CMSampleBuffer, of_type: SCStreamOutputType) {
        if of_type != SCStreamOutputType::Audio {
            return;
        }

        // Check if capturing state changed - if stopped, flush remaining audio
        let is_capturing = self.should_stop.load(Ordering::Relaxed);
        let was_capturing_prev = self.was_capturing.swap(is_capturing, Ordering::Relaxed);

        if !is_capturing && was_capturing_prev {
            // Just stopped - flush any remaining buffered audio to transcription
            if let Ok(mut out_buf) = self.resampled_buffer.lock() {
                if !out_buf.is_empty() {
                    let remaining_samples: Vec<f32> = out_buf.drain(..).collect();
                    debug!(
                        sample_count = remaining_samples.len(),
                        "Flushing remaining samples to transcription"
                    );

                    let metrics = AudioMetrics::analyze(&remaining_samples);
                    if metrics.is_speech(AudioSource::System) {
                        let timestamp_ms = get_timestamp_ms();

                        // Check for mic monitoring before sending
                        if !self.echo_suppressor.is_system_audio_mic_monitoring(
                            timestamp_ms,
                            &metrics,
                            &remaining_samples,
                        ) {
                            trace!(rms = %metrics.rms, samples = remaining_samples.len(), "Flushing final chunk");
                            let chunk = AudioChunk {
                                samples: remaining_samples,
                                source: AudioSource::System,
                                timestamp_ms,
                            };
                            try_send_audio_chunk(&self.audio_tx, chunk);
                        }
                    }
                }
            }

            // Always send a short silence tail when stopping so AssemblyAI can finalize turns.
            // (Without explicit silence frames, end_of_turn may not fire.)
            const STOP_SILENCE_CHUNKS: u32 = 6; // ~600ms at 100ms chunk size
            for _ in 0..STOP_SILENCE_CHUNKS {
                let timestamp_ms = get_timestamp_ms();
                let chunk = AudioChunk {
                    samples: vec![0.0; self.target_chunk_size],
                    source: AudioSource::System,
                    timestamp_ms,
                };
                try_send_audio_chunk(&self.audio_tx, chunk);
            }

            self.was_speaking.store(false, Ordering::Relaxed);
            self.silence_tail_remaining.store(0, Ordering::Relaxed);

            // Clear input buffer (not yet resampled, so can be discarded)
            if let Ok(mut buf) = self.input_buffer.lock() {
                buf.clear();
                trace!("Cleared input buffer");
            }
        }

        // Skip if paused (should_stop is misnamed - it's actually "is_capturing")
        if !is_capturing {
            return;
        }

        // Extract audio data from sample buffer
        if let Some(audio_data) = extract_audio_samples(&sample_buffer) {
            // Calculate audio level for visualization
            let rms = calculate_rms(&audio_data);
            let level = if rms > 0.001 {
                let db = 20.0 * rms.log10();
                let normalized = ((db + 60.0) / 60.0).clamp(0.0, 1.0);
                (normalized * 100.0) as u32
            } else {
                0
            };
            // Use fetch_max to prevent flickering when dual streams are active
            self.audio_level.fetch_max(level, Ordering::Relaxed);

            // Push native-rate samples into input buffer
            let mut in_buf = match self.input_buffer.lock() {
                Ok(b) => b,
                Err(_) => return,
            };
            in_buf.extend_from_slice(&audio_data);

            // Process when we have enough input samples
            let input_chunk_len = self.input_chunk_len;
            if in_buf.len() >= input_chunk_len {
                let frames_to_process = in_buf.drain(..input_chunk_len).collect::<Vec<_>>();
                drop(in_buf);

                // Resample to 16kHz
                if let Ok(mut rs) = self.resampler.lock() {
                    if let Ok(resampled_frames) = rs.process(&[frames_to_process], None) {
                        for chunk in resampled_frames {
                            if !chunk.is_empty() {
                                if let Ok(mut out_buf) = self.resampled_buffer.lock() {
                                    out_buf.extend(chunk);
                                }
                            }
                        }
                    }
                }
            }

            // Check output buffer separately (outside the input processing block)
            // to avoid sending multiple chunks per audio callback
            if let Ok(mut out_buf) = self.resampled_buffer.lock() {
                if out_buf.len() >= self.target_chunk_size {
                    let samples: Vec<f32> = out_buf.drain(..self.target_chunk_size).collect();
                    drop(out_buf);

                    let timestamp_ms = get_timestamp_ms();

                    // Simple VAD check
                    let metrics = AudioMetrics::analyze(&samples);

                    let is_mic_monitoring = self.echo_suppressor.is_system_audio_mic_monitoring(
                        timestamp_ms,
                        &metrics,
                        &samples,
                    );

                    let should_stream_to_provider =
                        metrics.should_stream_system_audio_to_provider() && !is_mic_monitoring;

                    // If we just transitioned from speech -> non-speech, send a short silence tail
                    // so AssemblyAI can detect end_of_turn.
                    if !should_stream_to_provider {
                        let was_speaking = self.was_speaking.swap(false, Ordering::Relaxed);
                        if was_speaking {
                            self.silence_tail_remaining.store(6, Ordering::Relaxed);
                            // ~600ms tail
                        }

                        let remaining = self.silence_tail_remaining.load(Ordering::Relaxed);
                        if remaining == 0 {
                            return;
                        }
                        self.silence_tail_remaining
                            .store(remaining.saturating_sub(1), Ordering::Relaxed);

                        // Send explicit silence frames (zeros) instead of non-speech audio.
                        trace!(
                            samples = samples.len(),
                            timestamp_ms,
                            "Sending system audio silence tail"
                        );
                        let chunk = AudioChunk {
                            samples: vec![0.0; samples.len()],
                            source: AudioSource::System,
                            timestamp_ms,
                        };
                        try_send_audio_chunk(&self.audio_tx, chunk);

                        return;
                    }

                    // We have provider-worthy audio; let AssemblyAI's VAD decide speech.
                    self.was_speaking.store(true, Ordering::Relaxed);
                    self.silence_tail_remaining.store(0, Ordering::Relaxed);

                    // Update echo suppressor with system audio info
                    self.echo_suppressor.update_system_audio(
                        timestamp_ms,
                        metrics.rms,
                        metrics.spectral_centroid,
                        &samples,
                    );

                    // Send to transcription
                    trace!(
                        rms = %metrics.rms,
                        zcr = %metrics.zcr,
                        local_speech = metrics.is_speech(AudioSource::System),
                        samples = samples.len(),
                        timestamp_ms,
                        "Sending system audio chunk to provider VAD"
                    );
                    let chunk = AudioChunk {
                        samples,
                        source: AudioSource::System,
                        timestamp_ms,
                    };
                    try_send_audio_chunk(&self.audio_tx, chunk);
                }
            }
        }
    }
}

/// Extract f32 audio samples from CMSampleBuffer and downmix to mono
fn extract_audio_samples(sample: &CMSampleBuffer) -> Option<Vec<f32>> {
    // Get audio buffer list from the sample
    let audio_buffer_list = sample.get_audio_buffer_list().ok()?;

    // ScreenCaptureKit typically provides audio as Float32 PCM
    // Get the first buffer (typically stereo interleaved)
    let buffer = audio_buffer_list.get(0)?;

    // Extract raw bytes
    let data = buffer.data();

    // Convert bytes to f32 samples (native endian Float32)
    let sample_count = data.len() / std::mem::size_of::<f32>();
    let mut samples = Vec::with_capacity(sample_count);

    // Downmix stereo to mono if we have 2 channels
    let channels = buffer.number_channels as usize;

    if channels == 1 {
        // Already mono, just convert bytes to f32
        for i in 0..sample_count {
            let offset = i * 4;
            if offset + 4 <= data.len() {
                let bytes = [
                    data[offset],
                    data[offset + 1],
                    data[offset + 2],
                    data[offset + 3],
                ];
                samples.push(f32::from_ne_bytes(bytes));
            }
        }
    } else {
        // Downmix to mono by averaging channels
        for i in 0..sample_count / channels {
            let mut sum = 0.0_f32;
            for ch in 0..channels {
                let offset = (i * channels + ch) * 4;
                if offset + 4 <= data.len() {
                    let bytes = [
                        data[offset],
                        data[offset + 1],
                        data[offset + 2],
                        data[offset + 3],
                    ];
                    sum += f32::from_ne_bytes(bytes);
                }
            }
            samples.push(sum / channels as f32); // Average for mono
        }
    }

    Some(samples)
}

/// Calculate RMS (root mean square) for audio level metering
fn calculate_rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }

    let sum_squares: f32 = samples.iter().map(|&s| s * s).sum();
    (sum_squares / samples.len() as f32).sqrt()
}

/// Capture system audio using macOS ScreenCaptureKit API.
/// Digital capture means zero contamination from microphone
pub fn capture_macos_system_audio(
    audio_tx: Sender<AudioChunk>,
    should_stop: Arc<AtomicBool>,
    audio_level: Arc<AtomicU32>,
    echo_suppressor: Arc<crate::audio::EchoSuppressor>,
) -> Result<(), Box<dyn std::error::Error>> {
    info!("Initializing ScreenCaptureKit");

    // Get shareable content
    let content = SCShareableContent::get()
        .map_err(|e| format!("Failed to get shareable content: {:?}", e))?;

    let displays = content.displays();
    let display = displays.first().ok_or("No displays found")?;

    // Capture audio from the display
    // When meeting apps are running, this captures their audio output.
    // The microphone is captured separately via CPAL.
    let filter = SCContentFilter::new().with_display_excluding_windows(display, &[]);

    // Configure audio-only capture from meeting apps
    let config = SCStreamConfiguration::new()
        .set_captures_audio(true)
        .map_err(|e| format!("Failed to set captures_audio: {:?}", e))?
        .set_excludes_current_process_audio(true)
        .map_err(|e| format!("Failed to set excludes_current_process_audio: {:?}", e))?;

    info!("Capturing audio ONLY from meeting apps (remote participants)");
    debug!("Microphone is captured separately");

    // ScreenCaptureKit captures at 48kHz, resample to 16kHz for AssemblyAI.
    let input_rate = 48_000_usize;
    let target_rate = 16_000_usize;
    let input_chunk_len = input_rate / 20; // 50ms of input for low-latency transcription

    let params = SincInterpolationParameters {
        sinc_len: 64,
        f_cutoff: 0.95,
        interpolation: SincInterpolationType::Linear,
        oversampling_factor: 32,
        window: WindowFunction::BlackmanHarris2,
    };

    let resampler = SincFixedIn::<f32>::new(
        target_rate as f64 / input_rate as f64,
        2.0,
        params,
        input_chunk_len,
        1, // mono
    )?;

    let handler = AudioStreamOutput {
        audio_tx: Arc::new(Mutex::new(audio_tx)),
        should_stop: Arc::clone(&should_stop),
        audio_level: Arc::clone(&audio_level),
        echo_suppressor,
        input_buffer: Arc::new(Mutex::new(Vec::new())),
        resampled_buffer: Arc::new(Mutex::new(Vec::new())),
        resampler: Arc::new(Mutex::new(resampler)),
        target_chunk_size: 800, // 50ms at 16kHz (minimum for AssemblyAI, maximum latency reduction)
        input_chunk_len,
        was_capturing: Arc::new(AtomicBool::new(true)), // Initially capturing
        was_speaking: Arc::new(AtomicBool::new(false)),
        silence_tail_remaining: Arc::new(AtomicU32::new(0)),
    };

    // Create and start stream
    let mut stream = SCStream::new(&filter, &config);
    stream.add_output_handler(handler, SCStreamOutputType::Audio);

    debug!("Capturing digital audio output");

    stream
        .start_capture()
        .map_err(|e| format!("Failed to start capture: {:?}", e))?;

    info!("System audio capture started");

    // Keep stream alive while is_capturing (should_stop is misnamed - it's actually is_capturing)
    while should_stop.load(Ordering::Relaxed) {
        std::thread::sleep(std::time::Duration::from_millis(100));
    }

    stream
        .stop_capture()
        .map_err(|e| format!("Failed to stop capture: {:?}", e))?;

    info!("System audio capture stopped");

    Ok(())
}
