use std::future::Future;
use std::sync::{Mutex as StdMutex, PoisonError};
use std::time::Duration;

use tokio::sync::{watch, Mutex, MutexGuard};
use tokio::time::{self, Instant};

const DOWNLOAD_IDLE_LIMIT: Duration = Duration::from_secs(60);

#[derive(Default)]
pub(crate) struct UpdateDownloadSlot {
    running: Mutex<()>,
    event_order: StdMutex<()>,
}

struct DownloadAttempt<'a, F: FnOnce()> {
    running: Option<MutexGuard<'a, ()>>,
    event_order: &'a StdMutex<()>,
    on_cancel: Option<F>,
}

impl<F: FnOnce()> DownloadAttempt<'_, F> {
    fn publish_result(&mut self, report: impl FnOnce()) {
        // Let an immediate retry through once this result is queued. A new
        // attempt waits for event_order before it can publish its own events.
        let _order = self
            .event_order
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        drop(self.running.take());
        report();
    }
}

impl<F: FnOnce()> Drop for DownloadAttempt<'_, F> {
    fn drop(&mut self) {
        if let Some(report) = self.on_cancel.take() {
            self.publish_result(report);
        }
    }
}

pub(super) async fn with_download_slot<T>(
    slot: &UpdateDownloadSlot,
    download: impl Future<Output = Result<T, String>>,
    report: impl FnOnce(&Result<T, String>),
    on_cancel: impl FnOnce(),
) -> Result<T, String> {
    let running = {
        let _order = slot
            .event_order
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        slot.running
            .try_lock()
            .map_err(|_| "An update download is already in progress".to_string())?
    };
    let mut attempt = DownloadAttempt {
        running: Some(running),
        event_order: &slot.event_order,
        on_cancel: Some(on_cancel),
    };
    let result = download.await;
    attempt.on_cancel = None;
    attempt.publish_result(|| report(&result));
    result
}

pub(super) struct DownloadProgress(watch::Sender<Instant>);

impl DownloadProgress {
    pub(super) fn received(&self, chunk_length: usize) {
        if chunk_length > 0 {
            self.0.send_replace(Instant::now());
        }
    }
}

pub(super) async fn download_with_timeout<F>(
    download: impl FnOnce(DownloadProgress) -> F,
) -> Result<Vec<u8>, String>
where
    F: Future<Output = Result<Vec<u8>, String>>,
{
    let (progress, last_progress) = watch::channel(Instant::now());
    tokio::select! {
        biased;
        result = download(DownloadProgress(progress)) => result,
        () = wait_for_stalled_download(last_progress) => Err("Downloading the update timed out".to_string()),
    }
}

async fn wait_for_stalled_download(last_progress: watch::Receiver<Instant>) {
    loop {
        let deadline = *last_progress.borrow() + DOWNLOAD_IDLE_LIMIT;
        time::sleep_until(deadline).await;
        // A chunk may have arrived since the timer was armed.
        if last_progress.borrow().elapsed() >= DOWNLOAD_IDLE_LIMIT {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use tokio::sync::oneshot;

    use super::*;

    #[tokio::test(start_paused = true)]
    async fn download_can_take_more_than_two_minutes_while_receiving_data() {
        let slot = UpdateDownloadSlot::default();
        let download = download_with_timeout(|progress| async move {
            for _ in 0..4 {
                time::sleep(Duration::from_secs(40)).await;
                progress.received(1);
            }
            Ok(vec![1, 2, 3])
        });

        assert_eq!(
            with_download_slot(
                &slot,
                download,
                |_| assert!(slot.running.try_lock().is_ok()),
                || {}
            )
            .await,
            Ok(vec![1, 2, 3])
        );
        assert!(slot.running.try_lock().is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_download_times_out_and_releases_its_slot() {
        let slot = UpdateDownloadSlot::default();
        let started = Instant::now();
        let download = download_with_timeout(|progress| async move {
            time::sleep(Duration::from_secs(40)).await;
            progress.received(1);
            std::future::pending().await
        });

        assert_eq!(
            with_download_slot(
                &slot,
                download,
                |_| assert!(slot.running.try_lock().is_ok()),
                || {}
            )
            .await,
            Err("Downloading the update timed out".to_string()),
        );
        assert_eq!(started.elapsed(), Duration::from_secs(100));
        assert!(slot.running.try_lock().is_ok());
    }

    #[tokio::test]
    async fn cancelled_download_reports_failure_and_releases_its_slot() {
        let slot = Arc::new(UpdateDownloadSlot::default());
        let (on_start, started) = oneshot::channel();
        let (on_cancel, cancelled) = oneshot::channel();
        let task_slot = Arc::clone(&slot);
        let task = tokio::spawn(async move {
            let download = async {
                let _ = on_start.send(());
                std::future::pending::<Result<(), String>>().await
            };
            with_download_slot(
                &task_slot,
                download,
                |_| panic!("download should be cancelled"),
                || {
                    let _ = on_cancel.send(task_slot.running.try_lock().is_ok());
                },
            )
            .await
        });
        started.await.unwrap();
        assert!(slot.running.try_lock().is_err());

        task.abort();

        assert!(task.await.unwrap_err().is_cancelled());
        assert!(cancelled.await.unwrap());
        assert!(slot.running.try_lock().is_ok());
    }
}
