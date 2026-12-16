//! Global bandwidth limiter shared by every connection of every download.
//!
//! A token bucket that is allowed to go into "debt": each caller reserves the
//! bytes it just received and is told how long to wait before reading more.
//! Because all connections reserve from the same bucket, the aggregate speed
//! matches the configured limit no matter how many connections are open
//! (the previous implementation limited each connection separately).

use std::sync::Mutex;
use std::time::{Duration, Instant};

const BURST_SECS: f64 = 0.25;
const MIN_BURST_BYTES: f64 = 32.0 * 1024.0;

#[derive(Debug)]
pub struct Bucket {
    rate: f64,
    allowance: f64,
    last: Instant,
}

impl Bucket {
    pub fn new(now: Instant) -> Self {
        Self {
            rate: 0.0,
            allowance: 0.0,
            last: now,
        }
    }

    /// `0` disables the limit.
    pub fn set_rate(&mut self, bytes_per_sec: u64, now: Instant) {
        self.rate = bytes_per_sec as f64;
        self.allowance = 0.0;
        self.last = now;
    }

    #[cfg(test)]
    pub fn rate(&self) -> u64 {
        self.rate as u64
    }

    /// Reserves `n` bytes and returns how long the caller has to wait.
    pub fn reserve(&mut self, now: Instant, n: u64) -> Duration {
        if self.rate <= 0.0 {
            return Duration::ZERO;
        }
        let elapsed = now.saturating_duration_since(self.last).as_secs_f64();
        self.last = now;
        let burst = (self.rate * BURST_SECS).max(MIN_BURST_BYTES);
        self.allowance = (self.allowance + elapsed * self.rate).min(burst);
        self.allowance -= n as f64;
        if self.allowance >= 0.0 {
            Duration::ZERO
        } else {
            Duration::from_secs_f64(-self.allowance / self.rate)
        }
    }
}

pub struct RateLimiter {
    inner: Mutex<Bucket>,
}

impl RateLimiter {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(Bucket::new(Instant::now())),
        }
    }

    pub fn set_limit_kbps(&self, kbps: u64) {
        self.inner
            .lock()
            .unwrap()
            .set_rate(kbps.saturating_mul(1024), Instant::now());
    }

    #[cfg(test)]
    pub fn limit_bps(&self) -> u64 {
        self.inner.lock().unwrap().rate()
    }

    pub fn reserve(&self, n: usize) -> Duration {
        self.inner.lock().unwrap().reserve(Instant::now(), n as u64)
    }
}

impl Default for RateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unlimited_never_waits() {
        let t0 = Instant::now();
        let mut b = Bucket::new(t0);
        assert_eq!(b.reserve(t0, 10_000_000), Duration::ZERO);
    }

    #[test]
    fn single_caller_is_paced_at_the_configured_rate() {
        let t0 = Instant::now();
        let mut b = Bucket::new(t0);
        b.set_rate(100_000, t0); // 100 KB/s

        // Each iteration the caller receives 50 KB, waits as told, repeats.
        let mut now = t0;
        for _ in 0..10 {
            let wait = b.reserve(now, 50_000);
            now += wait;
        }
        // 500 KB at 100 KB/s must take ~5 s (allow the small startup burst).
        let secs = now.duration_since(t0).as_secs_f64();
        assert!(secs > 4.5 && secs < 5.2, "took {secs}s");
    }

    #[test]
    fn concurrent_callers_share_one_budget() {
        let t0 = Instant::now();
        let mut b = Bucket::new(t0);
        b.set_rate(1000, t0);
        // 4 connections each reserve 1000 bytes at the same instant:
        // together they must be spread over ~4 s, not 1 s each in parallel.
        let waits: Vec<f64> = (0..4)
            .map(|_| b.reserve(t0, 1000).as_secs_f64())
            .collect();
        assert!((waits[0] - 1.0).abs() < 0.05, "{waits:?}");
        assert!((waits[3] - 4.0).abs() < 0.05, "{waits:?}");
    }

    #[test]
    fn idle_time_only_refills_up_to_the_burst() {
        let t0 = Instant::now();
        let mut b = Bucket::new(t0);
        b.set_rate(1_000_000, t0);
        // After a long idle period a burst (0.25 s worth) is free...
        let later = t0 + Duration::from_secs(60);
        assert_eq!(b.reserve(later, 200_000), Duration::ZERO);
        // ...but not an unbounded amount.
        let wait = b.reserve(later, 1_000_000);
        assert!(wait > Duration::from_millis(500), "{wait:?}");
    }

    #[test]
    fn changing_the_limit_resets_old_debt() {
        let t0 = Instant::now();
        let mut b = Bucket::new(t0);
        b.set_rate(10, t0);
        let _ = b.reserve(t0, 100_000); // huge debt at a tiny rate
        b.set_rate(0, t0);
        assert_eq!(b.reserve(t0, 100_000), Duration::ZERO);
        b.set_rate(1_000_000, t0);
        assert!(b.reserve(t0, 1000) < Duration::from_millis(5));
    }

    #[test]
    fn wrapper_reports_limit_in_bytes_per_second() {
        let l = RateLimiter::new();
        assert_eq!(l.limit_bps(), 0);
        l.set_limit_kbps(512);
        assert_eq!(l.limit_bps(), 512 * 1024);
        l.set_limit_kbps(0);
        assert_eq!(l.reserve(1 << 20), Duration::ZERO);
    }
}
