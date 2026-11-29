// Sub-PRD 9: OpenAI Whisper REST API STT
//
// Accumulates audio chunks into ~5 second segments, then sends each segment
// as a multipart form POST to https://api.openai.com/v1/audio/transcriptions.
// Parses the JSON response for transcription text and emits TranscriptResults.

use async_trait::async_trait;
use serde::Deserialize;
use tauri::AppHandle;
use tokio::sync::mpsc;

use crate::audio::AudioChunk;
use crate::stt::cloud_http::{self, BatchStatus, BatchTasks, BatchTiming, BATCH_PLACEHOLDER};
use crate::stt::provider::{STTProvider, STTProviderType, TranscriptResult};

/// Target segment duration in seconds before sending a batch to the API.
const SEGMENT_DURATION_SECS: f32 = 5.0;

/// Sample rate expected by the audio pipeline (16 kHz mono).
const SAMPLE_RATE: u32 = 16000;
const TRANSCRIPTIONS_URL: &str = "https://api.openai.com/v1/audio/transcriptions";

/// OpenAI Whisper transcription API response.
#[derive(Debug, Deserialize)]
struct WhisperResponse {
    text: Option<String>,
}

/// OpenAI Whisper REST API STT provider.
///
/// Accumulates PCM audio into ~5-second segments and POSTs them as WAV files
/// to the OpenAI /v1/audio/transcriptions endpoint.
pub struct WhisperApiSTT {
    api_key: String,
    language: String,
    result_tx: Option<mpsc::Sender<TranscriptResult>>,
    batches: BatchTasks,
    status: BatchStatus,
    /// Accumulated PCM samples for the current segment.
    audio_buffer: Vec<i16>,
    buffer_timing: BatchTiming,
    /// Total samples needed before sending (~5 seconds at 16 kHz).
    segment_sample_threshold: usize,
    #[cfg(test)]
    pub(super) transcriptions_url: Option<String>,
}

impl WhisperApiSTT {
    pub fn new() -> Self {
        Self {
            api_key: String::new(),
            language: "en".to_string(),
            result_tx: None,
            batches: BatchTasks::default(),
            status: BatchStatus::default(),
            audio_buffer: Vec::new(),
            buffer_timing: BatchTiming::default(),
            segment_sample_threshold: (SAMPLE_RATE as f32 * SEGMENT_DURATION_SECS) as usize,
            #[cfg(test)]
            transcriptions_url: None,
        }
    }

    /// Create with an API key.
    pub fn with_api_key(api_key: &str) -> Self {
        Self {
            api_key: api_key.to_string(),
            ..Self::new()
        }
    }

    /// Set the API key.
    pub fn set_api_key(&mut self, api_key: &str) {
        self.api_key = api_key.to_string();
    }

    pub(crate) fn set_status_context(&mut self, app: AppHandle, party: &str) {
        self.status = BatchStatus::new(Some(app), party);
    }

    fn transcription_url(&self) -> &str {
        #[cfg(test)]
        if let Some(url) = &self.transcriptions_url {
            return url;
        }
        TRANSCRIPTIONS_URL
    }

    fn spawn_segment(&mut self, samples: Vec<i16>, timing: BatchTiming) {
        let Some(result_tx) = self.result_tx.clone() else { return };
        let api_key = self.api_key.clone();
        let endpoint_url = self.transcription_url().to_owned();
        let language = self.language.clone();
        let status = self.status.clone();
        self.batches.spawn(result_tx, async move {
            Self::transcribe_segment(&api_key, &endpoint_url, &language, samples, timing, status)
                .await
        });
    }

    /// Encode accumulated PCM i16 samples as a WAV byte buffer (16-bit mono 16 kHz).
    fn encode_wav(samples: &[i16]) -> Vec<u8> {
        let data_len = (samples.len() * 2) as u32;
        let file_len = 36 + data_len; // RIFF header size minus 8 + data
        let mut buf = Vec::with_capacity(44 + data_len as usize);

        // RIFF header
        buf.extend_from_slice(b"RIFF");
        buf.extend_from_slice(&file_len.to_le_bytes());
        buf.extend_from_slice(b"WAVE");

        // fmt sub-chunk
        buf.extend_from_slice(b"fmt ");
        buf.extend_from_slice(&16u32.to_le_bytes()); // sub-chunk size
        buf.extend_from_slice(&1u16.to_le_bytes()); // PCM format
        buf.extend_from_slice(&1u16.to_le_bytes()); // mono
        buf.extend_from_slice(&SAMPLE_RATE.to_le_bytes()); // sample rate
        buf.extend_from_slice(&(SAMPLE_RATE * 2).to_le_bytes()); // byte rate
        buf.extend_from_slice(&2u16.to_le_bytes()); // block align
        buf.extend_from_slice(&16u16.to_le_bytes()); // bits per sample

        // data sub-chunk
        buf.extend_from_slice(b"data");
        buf.extend_from_slice(&data_len.to_le_bytes());
        for &sample in samples {
            buf.extend_from_slice(&sample.to_le_bytes());
        }

        buf
    }

    /// Send accumulated audio to the Whisper API and return the result.
    async fn transcribe_segment(
        api_key: &str,
        endpoint_url: &str,
        language: &str,
        samples: Vec<i16>,
        timing: BatchTiming,
        status: BatchStatus,
    ) -> Option<TranscriptResult> {
        let wav_data = Self::encode_wav(&samples);

        let client = cloud_http::client().ok()?;
        let file_part = reqwest::multipart::Part::bytes(wav_data)
            .file_name("audio.wav")
            .mime_str("audio/wav")
            .unwrap_or_else(|_| {
                reqwest::multipart::Part::bytes(Vec::new())
            });

        let mut form = reqwest::multipart::Form::new()
            .text("model", "whisper-1")
            .text("response_format", "json")
            .part("file", file_part);

        // Whisper API uses ISO 639-1 codes (e.g., "en", "es", "fr"); Auto-detect
        // (and an empty language) leaves the field out ("auto" is rejected with
        // HTTP 400). One mapping for every Whisper-style API: stt::language.
        if let Some(lang_code) = crate::stt::language::whisper_api_language(language) {
            form = form.text("language", lang_code);
        }

        let response = client
            .post(endpoint_url)
            .bearer_auth(api_key)
            .multipart(form)
            .send()
            .await;

        match response {
            Ok(resp) => {
                if resp.status().is_success() {
                    match resp.json::<WhisperResponse>().await {
                        Ok(whisper_resp) => {
                            status.succeeded();
                            if let Some(text) = whisper_resp.text {
                                let text = text.trim().to_string();
                                if !text.is_empty() {
                                    return Some(TranscriptResult {
                                        text,
                                        is_final: true,
                                        confidence: 0.95, // Whisper doesn't return confidence
                                        timestamp_ms: timing.start_ms,
                                        speaker: None,
                                        language: crate::stt::provider::reported_language(language),
                                        segment_id: None,
                                        duration_ms: Some(timing.duration_ms()),
                                        speaker_tag: None,
                                        turn: None,
                                    });
                                }
                            }
                        }
                        Err(e) => {
                            status.failed("whisper_api");
                            log::error!("WhisperApiSTT: Failed to parse response: {}", e);
                        }
                    }
                } else {
                    let http_status = resp.status();
                    status.http_error("whisper_api", http_status);
                    let body = resp.text().await.unwrap_or_default();
                    log::error!(
                        "WhisperApiSTT: API returned status {}: {}",
                        http_status,
                        body
                    );
                }
            }
            Err(e) => {
                status.failed("whisper_api");
                log::error!("WhisperApiSTT: Request failed: {}", e);
            }
        }
        None
    }
}

#[async_trait]
impl STTProvider for WhisperApiSTT {
    fn provider_name(&self) -> &str {
        "Whisper API"
    }

    fn provider_type(&self) -> STTProviderType {
        STTProviderType::WhisperApi
    }

    async fn start_stream(
        &mut self,
        result_tx: mpsc::Sender<TranscriptResult>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        if self.result_tx.is_some() {
            return Err("Stream already active".into());
        }

        if self.api_key.is_empty() {
            return Err("OpenAI API key not configured".into());
        }
        cloud_http::client()?;

        log::info!(
            "WhisperApiSTT: Starting stream (language: {})",
            self.language
        );

        self.result_tx = Some(result_tx);
        self.status.reset();
        self.audio_buffer.clear();

        log::info!("WhisperApiSTT: Stream started");
        Ok(())
    }

    async fn feed_audio(
        &mut self,
        chunk: AudioChunk,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let Some(result_tx) = &self.result_tx else { return Ok(()) };
        if chunk.pcm_data.is_empty() {
            return Ok(());
        }

        // Skip only absolute digital silence (all-zero samples).
        // System audio via WASAPI loopback can be very quiet, so use a
        // minimal threshold. The Whisper API handles silence gracefully.
        let mean_square = chunk.pcm_data.iter().map(|&s| f64::from(s).powi(2)).sum::<f64>()
            / chunk.pcm_data.len() as f64;
        if mean_square < 0.25 {
            return Ok(());
        }

        self.buffer_timing.append(&chunk, self.audio_buffer.is_empty());
        self.audio_buffer.extend_from_slice(&chunk.pcm_data);

        // When we have ~5 seconds of audio, send it as a batch
        if self.audio_buffer.len() >= self.segment_sample_threshold {
            let segment = std::mem::take(&mut self.audio_buffer);
            let timing = self.buffer_timing;

            let interim = TranscriptResult {
                text: BATCH_PLACEHOLDER.to_string(),
                is_final: false,
                confidence: 0.0,
                timestamp_ms: timing.start_ms,
                speaker: None,
                language: crate::stt::provider::reported_language(&self.language),
                segment_id: None,
                duration_ms: Some(timing.duration_ms()),
                speaker_tag: None,
                turn: None,
            };
            let _ = result_tx.send(interim).await;
            self.spawn_segment(segment, timing);
        }

        Ok(())
    }

    async fn stop_stream(&mut self) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        if self.result_tx.is_none() {
            return Ok(());
        }

        log::info!("WhisperApiSTT: Stopping stream");

        if !self.audio_buffer.is_empty() {
            let segment = std::mem::take(&mut self.audio_buffer);
            self.spawn_segment(segment, self.buffer_timing);
        }

        self.result_tx = None;
        std::mem::take(&mut self.batches).finish("Whisper API").await;

        log::info!("WhisperApiSTT: Stream stopped");
        Ok(())
    }

    async fn test_connection(&self) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
        if self.api_key.is_empty() {
            return Err("No API key configured".into());
        }

        log::info!("WhisperApiSTT: Testing connection...");

        // Test by listing models -- a lightweight authenticated endpoint
        let response = cloud_http::client()?
            .get("https://api.openai.com/v1/models")
            .bearer_auth(&self.api_key)
            .send()
            .await?;

        let success = response.status().is_success();
        if success {
            log::info!("WhisperApiSTT: Connection test passed");
        } else {
            log::warn!(
                "WhisperApiSTT: Connection test failed with status {}",
                response.status()
            );
        }

        Ok(success)
    }

    fn set_language(&mut self, language: &str) {
        self.language = language.to_string();
        log::info!("WhisperApiSTT: Language set to {}", self.language);
    }
}
