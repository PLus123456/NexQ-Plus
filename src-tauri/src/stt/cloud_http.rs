use std::future::Future;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use reqwest::{Client, StatusCode};
use tauri::{AppHandle, Emitter};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinSet;

use super::provider::TranscriptResult;
use crate::audio::AudioChunk;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const READ_TIMEOUT: Duration = Duration::from_secs(20);
const FAILED_BATCH_LIMIT: u8 = 3;
/// Leave time for result forwarding and recording cleanup inside the capture's stop budget.
pub(super) const STOP_DRAIN: Duration = Duration::from_millis(8_500);
pub(super) const STOP_FORWARD_GRACE: Duration = Duration::from_millis(500);
pub(super) const BATCH_PLACEHOLDER: &str = "[transcribing...]";

/// Capture time spanned by a 16 kHz audio batch, independent of network latency.
#[derive(Clone, Copy, Default)]
pub(super) struct BatchTiming {
    pub(super) start_ms: u64,
    pub(super) end_ms: u64,
}

impl BatchTiming {
    pub(super) fn append(&mut self, chunk: &AudioChunk, first: bool) {
        if first {
            self.start_ms = chunk
                .timestamp_ms
                .saturating_sub(chunk.pcm_data.len() as u64 / 16);
            self.end_ms = chunk.timestamp_ms;
        } else {
            self.end_ms = self.end_ms.max(chunk.timestamp_ms);
        }
    }

    pub(super) fn duration_ms(self) -> u64 {
        self.end_ms.saturating_sub(self.start_ms)
    }
}

/// Shared by the built-in REST providers' probes and transcription requests.
pub(super) fn client() -> Result<Client, String> {
    static CLIENT: OnceLock<Result<Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            Client::builder()
                .connect_timeout(Duration::from_secs(4))
                .read_timeout(READ_TIMEOUT)
                .timeout(REQUEST_TIMEOUT)
                .build()
                .map_err(|e| e.to_string())
        })
        .clone()
}

/// Stop unfinished requests at the meeting's deadline so ordered results can still be forwarded.
pub(super) async fn run_until_cancelled<T>(
    mut cancel_requests: watch::Receiver<bool>,
    request: impl Future<Output = Option<T>>,
) -> Option<T> {
    if *cancel_requests.borrow() {
        return None;
    }
    tokio::select! {
        biased;
        result = request => result,
        _ = cancel_requests.changed() => None,
    }
}

/// Own requests through shutdown and send their results in capture order.
pub(super) struct BatchTasks {
    tasks: JoinSet<()>,
    previous: Option<oneshot::Receiver<()>>,
    cancel_requests: watch::Sender<bool>,
}

impl Default for BatchTasks {
    fn default() -> Self {
        Self {
            tasks: JoinSet::new(),
            previous: None,
            cancel_requests: watch::Sender::new(false),
        }
    }
}

impl BatchTasks {
    pub(super) fn spawn(
        &mut self,
        output: mpsc::Sender<TranscriptResult>,
        request: impl Future<Output = Option<TranscriptResult>> + Send + 'static,
    ) {
        while let Some(result) = self.tasks.try_join_next() {
            if let Err(error) = result {
                log::warn!("STT batch task stopped early: {error}");
            }
        }
        let (done, current) = oneshot::channel();
        let previous = self.previous.replace(current);
        let cancel_requests = self.cancel_requests.subscribe();
        self.tasks.spawn(async move {
            // Run the HTTP requests concurrently, then wait for the preceding
            // batch to finish forwarding before publishing this result.
            let _done = done;
            let result = run_until_cancelled(cancel_requests, request).await;
            if let Some(previous) = previous {
                let _ = previous.await;
            }
            if let Some(result) = result {
                let _ = output.send(result).await;
            }
        });
    }

    async fn join(&mut self, provider: &str) {
        while let Some(result) = self.tasks.join_next().await {
            if let Err(error) = result {
                log::warn!("{provider} batch task stopped early: {error}");
            }
        }
    }

    pub(super) async fn finish(mut self, provider: &str) {
        let drained = tokio::time::timeout(STOP_DRAIN, self.join(provider)).await;
        if drained.is_err() {
            log::warn!("Stopped waiting for {provider}; in-flight audio may be missing");
            self.cancel_requests.send_replace(true);
            if tokio::time::timeout(STOP_FORWARD_GRACE, self.join(provider))
                .await
                .is_err()
            {
                self.tasks.shutdown().await;
            }
        }
    }
}

#[derive(Default)]
struct BatchErrors {
    reported_http_errors: AtomicU8,
    consecutive_failures: AtomicU8,
}

impl BatchErrors {
    fn failed(&self) -> bool {
        self.consecutive_failures
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |count| {
                (count < FAILED_BATCH_LIMIT).then_some(count + 1)
            })
            == Ok(FAILED_BATCH_LIMIT - 1)
    }

    fn succeeded(&self) {
        self.consecutive_failures.store(0, Ordering::Relaxed);
    }
}

/// Report actionable HTTP errors once per stream, and a failed streak once until recovery.
#[derive(Clone, Default)]
pub(super) struct BatchStatus {
    app: Option<AppHandle>,
    party: String,
    errors: Arc<BatchErrors>,
}

impl BatchStatus {
    pub(super) fn new(app: Option<AppHandle>, party: &str) -> Self {
        Self {
            app,
            party: party.to_string(),
            ..Self::default()
        }
    }

    pub(super) fn reset(&mut self) {
        self.errors = Arc::new(BatchErrors::default());
    }

    pub(super) fn succeeded(&self) {
        self.errors.succeeded();
    }

    pub(super) fn failed(&self, provider: &str) {
        if self.errors.failed() {
            self.emit_error(provider, "Several audio batches failed to transcribe. Check your connection and transcription settings.");
        }
    }

    pub(super) fn http_error(&self, provider: &str, status: StatusCode) {
        let (flag, message) = match status {
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => (
                1,
                format!(
                    "Authentication rejected (HTTP {}). Check the API key and its permissions.",
                    status.as_u16()
                ),
            ),
            StatusCode::TOO_MANY_REQUESTS => (
                2,
                "Rate limit reached (HTTP 429). Wait a moment and try again.".to_string(),
            ),
            _ => return self.failed(provider),
        };
        if self
            .errors
            .reported_http_errors
            .fetch_or(flag, Ordering::Relaxed)
            & flag
            == 0
        {
            self.emit_error(provider, &message);
        }
    }

    fn emit_error(&self, provider: &str, message: &str) {
        if let Some(app) = &self.app {
            let _ = app.emit(
                "stt_connection_status",
                serde_json::json!({
                    "provider": provider,
                    "party": self.party,
                    "status": "error",
                    "message": message,
                }),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::{side_swap::SwapSignal, AudioSource};
    use crate::stt::{
        azure_speech::AzureSpeechSTT, groq_whisper::GroqWhisperSTT, provider::STTProvider,
        whisper_api::WhisperApiSTT,
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    async fn read_request(socket: &mut TcpStream) -> Vec<u8> {
        let mut request = Vec::new();
        let (header_len, body_len) = loop {
            assert!(socket.read_buf(&mut request).await.unwrap() > 0);
            if let Some(end) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                let headers = std::str::from_utf8(&request[..end]).unwrap();
                let body_len = headers
                    .lines()
                    .find_map(|line| {
                        let (key, value) = line.split_once(':')?;
                        key.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap_or(0);
                break (end + 4, body_len);
            }
        };
        while request.len() < header_len + body_len {
            assert!(socket.read_buf(&mut request).await.unwrap() > 0);
        }
        request.split_off(header_len)
    }

    async fn respond_after(listener: TcpListener, delay: Duration, body: &str) {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_request(&mut socket).await;
        tokio::time::sleep(delay).await;
        respond(&mut socket, body).await;
    }

    async fn respond(socket: &mut TcpStream, body: &str) {
        socket.write_all(format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len(),
        ).as_bytes()).await.unwrap();
    }

    async fn stop_and_collect(
        provider: &mut dyn STTProvider,
        batches: &[(usize, i16)],
    ) -> Vec<String> {
        tokio::time::timeout(Duration::from_secs(11), async {
            let (tx, mut rx) = mpsc::channel(8);
            let signal = SwapSignal::default();
            provider.start_stream(signal.attach(&tx)).await.unwrap();
            let mut timestamp_ms = 1_800_000_000_000;
            for &(samples, value) in batches {
                timestamp_ms += samples as u64 / 16;
                provider
                    .feed_audio(AudioChunk {
                        pcm_data: vec![value; samples],
                        source: AudioSource::System,
                        timestamp_ms,
                        is_speech: true,
                    })
                    .await
                    .unwrap();
            }
            provider.stop_stream().await.unwrap();
            // Mirror the capture worker's budget for forwarding results after stop_stream.
            signal.drained(Duration::from_secs(1)).await;
            drop(tx);
            let mut finals = Vec::new();
            while let Some(tagged) = rx.recv().await {
                if tagged.result.is_final {
                    finals.push(tagged.result.text);
                }
            }
            finals
        })
        .await
        .expect("stop and result forwarding must fit in the capture stop budget")
    }

    #[tokio::test]
    async fn whisper_stop_drains_a_slow_final_batch() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut provider = WhisperApiSTT::with_api_key("test");
        provider.transcriptions_url =
            Some(format!("http://{}/test", listener.local_addr().unwrap()));
        let server = tokio::spawn(respond_after(
            listener,
            Duration::from_millis(1_250),
            r#"{"text":"last words"}"#,
        ));
        assert_eq!(
            stop_and_collect(&mut provider, &[(16_000, 1_000)]).await,
            ["last words"]
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn azure_stop_drains_an_in_flight_full_batch() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut provider = AzureSpeechSTT::with_config("test", "eastus");
        provider.transcriptions_url =
            Some(format!("http://{}/test", listener.local_addr().unwrap()));
        let server = tokio::spawn(respond_after(
            listener,
            Duration::from_millis(1_250),
            r#"{"RecognitionStatus":"Success","DisplayText":"last words"}"#,
        ));
        assert_eq!(
            stop_and_collect(&mut provider, &[(80_000, 1_000)]).await,
            ["last words"]
        );
        server.await.unwrap();
    }

    async fn reply_to_tail_first(listener: TcpListener, delay_first: Option<Duration>) {
        let tail_responded = Arc::new(tokio::sync::Notify::new());
        let mut peers = JoinSet::new();
        for _ in 0..2 {
            let tail_responded = tail_responded.clone();
            let (mut socket, _) = listener.accept().await.unwrap();
            peers.spawn(async move {
                let body = read_request(&mut socket).await;
                let wav = body
                    .windows(4)
                    .position(|window| window == b"RIFF")
                    .unwrap();
                let sample = i16::from_le_bytes(body[wav + 44..wav + 46].try_into().unwrap());
                if sample == 1_000 {
                    tail_responded.notified().await;
                    if let Some(delay) = delay_first {
                        tokio::time::sleep(delay).await;
                        respond(&mut socket, r#"{"text":"first words"}"#).await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } else {
                    assert_eq!(sample, 2_000);
                    respond(&mut socket, r#"{"text":"last words"}"#).await;
                    tail_responded.notify_one();
                }
            });
        }
        while let Some(peer) = peers.join_next().await {
            peer.unwrap();
        }
    }

    #[tokio::test]
    async fn a_fast_tail_batch_does_not_precede_the_slower_full_batch() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut provider = WhisperApiSTT::with_api_key("test");
        provider.transcriptions_url =
            Some(format!("http://{}/test", listener.local_addr().unwrap()));
        let server = tokio::spawn(reply_to_tail_first(
            listener,
            Some(Duration::from_millis(1_250)),
        ));
        let finals = stop_and_collect(&mut provider, &[(80_000, 1_000), (16_000, 2_000)]).await;
        assert_eq!(finals, ["first words", "last words"]);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn groq_stop_keeps_a_completed_tail_behind_a_stalled_batch() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut provider = GroqWhisperSTT::with_api_key("test");
        provider.transcriptions_url =
            Some(format!("http://{}/test", listener.local_addr().unwrap()));
        let server = tokio::spawn(reply_to_tail_first(listener, None));
        let finals = stop_and_collect(&mut provider, &[(80_000, 1_000), (16_000, 2_000)]).await;
        assert_eq!(finals, ["last words"]);
        server.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn a_stalled_batch_is_cancelled_within_the_stop_budget() {
        let mut tasks = BatchTasks::default();
        let (sender, mut receiver) = mpsc::channel(2);
        tasks.spawn(sender.clone(), std::future::pending());
        tasks.spawn(sender, async {
            Some(TranscriptResult {
                text: "completed batch".into(),
                is_final: true,
                confidence: 1.0,
                timestamp_ms: 2_000,
                speaker: None,
                language: None,
                segment_id: None,
                duration_ms: Some(500),
                speaker_tag: None,
                turn: None,
            })
        });
        let start = tokio::time::Instant::now();
        tasks.finish("test").await;
        assert_eq!(start.elapsed(), Duration::from_millis(8_500));
        assert_eq!(receiver.recv().await.unwrap().text, "completed batch");
        assert!(receiver.recv().await.is_none());
    }

    #[tokio::test]
    async fn a_batch_response_can_take_ten_seconds() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(respond_after(listener, Duration::from_secs(10), "{}"));
        let response = tokio::time::timeout(Duration::from_secs(15), async {
            client()
                .unwrap()
                .get(format!("http://{address}/test"))
                .send()
                .await?
                .text()
                .await
        })
        .await
        .unwrap()
        .unwrap();
        assert_eq!(response, "{}");
        server.await.unwrap();
    }

    #[test]
    fn alerts_once_for_consecutive_batch_failures_and_rearms_after_success() {
        let errors = BatchErrors::default();
        assert!(!errors.failed());
        assert!(!errors.failed());
        errors.succeeded();
        for _ in 0..2 {
            assert!(!errors.failed());
            assert!(!errors.failed());
            assert!(errors.failed());
            assert!(!errors.failed());
            assert!(!errors.failed());
            errors.succeeded();
        }
    }

    #[tokio::test]
    async fn the_rest_deadline_includes_a_stalled_response_body() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            read_request(&mut socket).await;
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{")
                .await
                .unwrap();
            std::future::pending::<()>().await;
        });
        let error = tokio::time::timeout(READ_TIMEOUT + Duration::from_secs(2), async {
            let response = client()
                .unwrap()
                .get(format!("http://{address}/test"))
                .send()
                .await
                .unwrap();
            response.bytes().await.unwrap_err()
        })
        .await
        .expect("the configured deadline must expire before the outer timeout");
        assert!(error.is_timeout());
        server.abort();
    }
}
