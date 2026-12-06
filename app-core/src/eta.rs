//! Rough finish-time estimates for jobs spread over parallel workers, from
//! how long recent jobs took. Estimates are absent until there is something
//! to base them on.

use std::{collections::VecDeque, time::Duration};

const RECENT_JOBS: usize = 10;

/// A job that is running now.
pub(crate) struct RunningJob {
    pub(crate) elapsed: Duration,
    /// Reported progress from 0 to 1, when the job reports any.
    pub(crate) progress: Option<f64>,
}

/// Progress below this is too early to extrapolate from.
const MIN_PROGRESS: f64 = 0.1;

/// Durations of the most recent finished jobs.
#[derive(Default)]
pub(crate) struct RecentDurations(VecDeque<Duration>);

impl RecentDurations {
    pub(crate) fn record(&mut self, duration: Duration) {
        if self.0.len() == RECENT_JOBS {
            self.0.pop_front();
        }
        self.0.push_back(duration);
    }

    fn mean_seconds(&self) -> Option<f64> {
        if self.0.is_empty() {
            return None;
        }
        let total: f64 = self.0.iter().map(Duration::as_secs_f64).sum();
        Some(total / self.0.len() as f64)
    }
}

/// Seconds until each running job and then each queued job (in queue order)
/// finishes, with `workers` jobs running at a time. `None` where there is no
/// basis for an estimate.
pub(crate) fn finish_times(
    recent: &RecentDurations,
    running: &[RunningJob],
    queued: usize,
    workers: usize,
) -> (Vec<Option<u64>>, Vec<Option<u64>>) {
    let projected_totals: Vec<f64> = running
        .iter()
        .filter_map(|job| {
            let progress = job.progress.filter(|p| *p >= MIN_PROGRESS)?;
            Some(job.elapsed.as_secs_f64() / progress)
        })
        .collect();
    let typical = recent.mean_seconds().or_else(|| {
        (!projected_totals.is_empty())
            .then(|| projected_totals.iter().sum::<f64>() / projected_totals.len() as f64)
    });

    let running_left: Vec<Option<f64>> = running
        .iter()
        .map(|job| {
            let elapsed = job.elapsed.as_secs_f64();
            match job.progress.filter(|p| *p >= MIN_PROGRESS) {
                Some(progress) => Some(elapsed * (1.0 - progress) / progress),
                None => typical.map(|total| (total - elapsed).max(0.0)),
            }
        })
        .collect();

    let queued_left = match typical {
        Some(typical) => {
            let mut free_at: Vec<f64> = running_left
                .iter()
                .map(|left| left.unwrap_or(typical))
                .take(workers.max(1))
                .collect();
            free_at.resize(workers.max(1), 0.0);
            (0..queued)
                .map(|_| {
                    let slot = free_at.iter_mut().min_by(|a, b| a.total_cmp(b))?;
                    *slot += typical;
                    Some(*slot)
                })
                .collect()
        }
        None => vec![None; queued],
    };

    let rounded = |left: Option<f64>| left.map(|seconds| seconds.ceil() as u64);
    (
        running_left.into_iter().map(rounded).collect(),
        queued_left.into_iter().map(rounded).collect(),
    )
}
