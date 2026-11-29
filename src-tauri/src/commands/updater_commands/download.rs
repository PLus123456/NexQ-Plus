use std::future::Future;
use std::time::Duration;

use tokio::sync::{watch, Mutex};
use tokio::time::{self, Instant};

const DOWNLOAD_IDLE_LIMIT: Duration = Duration::from_secs(60);

struct OnDownloadCancel<F: FnOnce()>(Option<F>);

impl<F: FnOnce()> Drop for OnDownloadCancel<F> {
    fn drop(&mut self) {
        if let Some(report) = self.0.take() {
            report();
        }
    }
}

pub(super) async fn with_download_slot<T>(
    slot: &Mutex<()>,
    download: impl Future<Output = Result<T, String>>,
    on_cancel: impl FnOnce(),
) -> Result<T, String> {
    let _guard = slot
        .try_lock()
        .map_err(|_| "An update download is already in progress".to_string())?;
    let mut cancel_report = OnDownloadCancel(Some(on_cancel));
    let result = download.await;
    cancel_report.0 = None;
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
        let slot = Mutex::new(());
        let download = download_with_timeout(|progress| async move {
            for _ in 0..4 {
                time::sleep(Duration::from_secs(40)).await;
                progress.received(1);
            }
            Ok(vec![1, 2, 3])
        });

        assert_eq!(
            with_download_slot(&slot, download, || {}).await,
            Ok(vec![1, 2, 3])
        );
        assert!(slot.try_lock().is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_download_times_out_and_releases_its_slot() {
        let slot = Mutex::new(());
        let started = Instant::now();
        let download = download_with_timeout(|progress| async move {
            time::sleep(Duration::from_secs(40)).await;
            progress.received(1);
            std::future::pending().await
        });

        assert_eq!(
            with_download_slot(&slot, download, || {}).await,
            Err("Downloading the update timed out".to_string()),
        );
        assert_eq!(started.elapsed(), Duration::from_secs(100));
        assert!(slot.try_lock().is_ok());
    }

    #[tokio::test]
    async fn cancelled_download_reports_failure_and_releases_its_slot() {
        let slot = Arc::new(Mutex::new(()));
        let (on_start, started) = oneshot::channel();
        let (on_cancel, cancelled) = oneshot::channel();
        let task_slot = Arc::clone(&slot);
        let task = tokio::spawn(async move {
            let download = async {
                let _ = on_start.send(());
                std::future::pending::<Result<(), String>>().await
            };
            with_download_slot(&task_slot, download, || {
                let _ = on_cancel.send(());
            })
            .await
        });
        started.await.unwrap();
        assert!(slot.try_lock().is_err());

        task.abort();

        assert!(task.await.unwrap_err().is_cancelled());
        assert!(cancelled.await.is_ok());
        assert!(slot.try_lock().is_ok());
    }
}
