//! Block scheduling for segmented (multi-connection) downloads.
//!
//! The file starts as one block per connection. When a connection runs out of
//! work it *splits the largest block that is still being downloaded* and takes
//! the second half (IDM's "dynamic segmentation"), so no connection sits idle
//! while a big block is still being downloaded by a single one.
//!
//! At the very end nothing is big enough to split any more. If one connection
//! is then far slower than the others, or has gone silent, an idle connection
//! **takes over** the rest of its block: the old one is dropped, the new one
//! continues from the same position. One bad connection can no longer hold the
//! whole download hostage at 99 %.
//!
//! Ownership is tracked with leases: a block can be taken over, and the
//! previous owner then notices (`owns` turns false) and stops writing.
//!
//! This module is pure logic (no I/O, no async; time is passed in) so it is
//! unit tested directly.

use crate::model::BlockState;
use std::collections::{BTreeSet, VecDeque};
use std::time::{Duration, Instant};

/// Smallest initial block.
pub const MIN_BLOCK_SIZE: u64 = 1024 * 1024;
/// Splitting never produces a part smaller than this.
pub const MIN_SPLIT_PART: u64 = 1024 * 1024;
/// Upper bound on the number of blocks created up-front.
pub const MAX_BLOCKS: u64 = 128;
/// Most connections one download may use.
pub const MAX_CONNECTIONS: usize = 32;

/// A connection has to hold its block this long before its speed is judged.
const JUDGE_AFTER: Duration = Duration::from_secs(1);
/// No new data for this long (and at least 3× the usual wait for a first
/// byte) while other connections are receiving: the connection is stuck.
const STALL_MIN: Duration = Duration::from_secs(2);
/// A take-over costs a new request, so it has to save real time.
const TAKEOVER_MIN_SECS: f64 = 1.5;
/// …and the current owner must need this many times longer than a fresh one.
const TAKEOVER_FACTOR: f64 = 3.0;
/// A block is not passed around forever (a server that is slow for everyone).
const MAX_TAKEOVERS: u8 = 4;
/// Before any connection got data, assume this wait for the first byte.
const DEFAULT_FIRST_BYTE: Duration = Duration::from_millis(500);

/// Cuts `[0, total_bytes)` into one block per connection (blocks are at least
/// `MIN_BLOCK_SIZE`, so a small file gets fewer). Fewer, bigger blocks mean
/// fewer requests: every request costs a round trip to the server, and the
/// dynamic splitting keeps the connections busy anyway.
pub fn build_blocks(total_bytes: u64, connections: usize) -> Vec<BlockState> {
    if total_bytes == 0 {
        return Vec::new();
    }
    let target = (connections.clamp(1, MAX_CONNECTIONS) as u64).min(MAX_BLOCKS);
    let block_size = total_bytes.div_ceil(target).max(MIN_BLOCK_SIZE);

    let mut blocks = Vec::new();
    let mut start = 0u64;
    while start < total_bytes {
        let end = (start + block_size - 1).min(total_bytes - 1);
        blocks.push(BlockState {
            id: blocks.len(),
            start,
            end,
            cursor: start,
            done: false,
        });
        start = end + 1;
    }
    blocks
}

/// The right to download one block. It ends when the block is finished,
/// released, or taken over by another connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Lease {
    pub idx: usize,
    gen: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Claim {
    Got(Lease),
    /// Nothing to take right now, but other connections are still working:
    /// ask again shortly (one of them may turn out to be stuck).
    Wait,
    /// Everything is downloaded or being finished: this connection can stop.
    Done,
}

/// How the current owner of a block is doing.
#[derive(Debug, Clone, Copy)]
struct Track {
    gen: u64,
    /// When the current owner got the block.
    since: Instant,
    /// The cursor at that moment.
    from: u64,
    /// Last time the cursor moved (or `since`).
    last_move: Instant,
    moved: bool,
    takeovers: u8,
}

impl Track {
    fn fresh(now: Instant, cursor: u64) -> Self {
        Self {
            gen: 0,
            since: now,
            from: cursor,
            last_move: now,
            moved: false,
            takeovers: 0,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SegState {
    pub blocks: Vec<BlockState>,
    track: Vec<Track>,
    queue: VecDeque<usize>,
    active: BTreeSet<usize>,
    /// Typical wait between asking for a block and its first data (EMA, seconds).
    first_byte: Option<f64>,
    /// Typical speed of a connection that finished its block (EMA, bytes/s).
    done_rate: f64,
}

impl SegState {
    /// Builds the scheduler from (possibly partially downloaded) blocks.
    pub fn new(blocks: Vec<BlockState>) -> Self {
        let now = Instant::now();
        let queue = blocks
            .iter()
            .enumerate()
            .filter(|(_, b)| !b.done && b.cursor <= b.end)
            .map(|(i, _)| i)
            .collect();
        let track = blocks.iter().map(|b| Track::fresh(now, b.cursor)).collect();
        Self {
            blocks,
            track,
            queue,
            active: BTreeSet::new(),
            first_byte: None,
            done_rate: 0.0,
        }
    }

    /// Work for a connection: a pending block, half of the biggest running
    /// block, or the rest of a block whose connection is stuck or far too slow.
    pub fn claim(&mut self, now: Instant) -> Claim {
        if let Some(i) = self.queue.pop_front() {
            self.active.insert(i);
            return Claim::Got(self.lease_new(i, now));
        }
        if let Some(lease) = self.split_largest(now) {
            return Claim::Got(lease);
        }
        if let Some(lease) = self.take_over(now) {
            return Claim::Got(lease);
        }
        if self.active.iter().any(|&i| self.has_work(i)) {
            Claim::Wait
        } else {
            Claim::Done
        }
    }

    fn has_work(&self, i: usize) -> bool {
        let b = &self.blocks[i];
        !b.done && b.cursor <= b.end
    }

    fn remaining(&self, i: usize) -> u64 {
        let b = &self.blocks[i];
        if b.done || b.cursor > b.end {
            0
        } else {
            b.end - b.cursor + 1
        }
    }

    /// Bytes per second of the block's current owner, once it is judgeable.
    fn owner_rate(&self, i: usize, now: Instant) -> Option<f64> {
        self.rate_since_claim(i, now, JUDGE_AFTER)
    }

    fn rate_since_claim(&self, i: usize, now: Instant, min_held: Duration) -> Option<f64> {
        let t = &self.track[i];
        let held = now.saturating_duration_since(t.since);
        if held < min_held || held.is_zero() {
            return None;
        }
        let got = self.blocks[i].cursor.saturating_sub(t.from) as f64;
        Some(got / held.as_secs_f64())
    }

    fn first_byte_secs(&self) -> f64 {
        self.first_byte.unwrap_or(DEFAULT_FIRST_BYTE.as_secs_f64())
    }

    /// The speed a fresh connection can expect: the best current or recent one.
    fn reference_rate(&self, except: usize, now: Instant) -> f64 {
        self.active
            .iter()
            .filter(|&&i| i != except && self.has_work(i))
            .filter_map(|&i| self.owner_rate(i, now))
            .fold(self.done_rate, f64::max)
    }

    fn lease_new(&mut self, i: usize, now: Instant) -> Lease {
        let cursor = self.blocks[i].cursor;
        let t = &mut self.track[i];
        t.gen += 1;
        t.since = now;
        t.from = cursor;
        t.last_move = now;
        t.moved = false;
        Lease { idx: i, gen: t.gen }
    }

    fn split_largest(&mut self, now: Instant) -> Option<Lease> {
        let first_byte = self.first_byte_secs();
        let (idx, remaining) = self
            .active
            .iter()
            .map(|&i| (i, self.remaining(i)))
            .filter(|&(i, rem)| {
                if rem < MIN_SPLIT_PART * 2 {
                    return false;
                }
                // Not worth a new request when the owner is about to finish anyway.
                match self.owner_rate(i, now) {
                    Some(rate) if rate > 0.0 => rem as f64 / rate > 2.0 * first_byte,
                    _ => true,
                }
            })
            .max_by_key(|&(_, rem)| rem)?;

        let mid = self.blocks[idx].cursor + remaining / 2;
        let old_end = self.blocks[idx].end;
        self.blocks[idx].end = mid - 1;

        let new_idx = self.blocks.len();
        self.blocks.push(BlockState {
            id: new_idx,
            start: mid,
            end: old_end,
            cursor: mid,
            done: false,
        });
        self.track.push(Track::fresh(now, mid));
        self.active.insert(new_idx);
        Some(self.lease_new(new_idx, now))
    }

    /// The rest of the block whose owner would need the longest, if a fresh
    /// connection would clearly do it faster (or the owner has gone silent).
    fn take_over(&mut self, now: Instant) -> Option<Lease> {
        let first_byte = self.first_byte_secs();
        let stall_after = STALL_MIN.as_secs_f64().max(3.0 * first_byte);
        let mut best: Option<(usize, f64)> = None;

        for &i in &self.active {
            let rem = self.remaining(i);
            let t = &self.track[i];
            if rem == 0 || t.takeovers >= MAX_TAKEOVERS {
                continue;
            }
            let reference = self.reference_rate(i, now);
            if reference <= 0.0 {
                continue; // nobody is getting data: the server is slow for everyone
            }
            let fresh = first_byte + rem as f64 / reference;
            let quiet = now.saturating_duration_since(t.last_move).as_secs_f64();
            let owner = if quiet >= stall_after {
                f64::INFINITY // stuck
            } else {
                match self.owner_rate(i, now) {
                    Some(rate) if rate > 0.0 => rem as f64 / rate,
                    _ => continue, // too early to tell
                }
            };
            let worth = owner.is_infinite()
                || (owner > TAKEOVER_MIN_SECS && owner > TAKEOVER_FACTOR * fresh);
            if worth && best.map_or(true, |(_, o)| owner > o) {
                best = Some((i, owner));
            }
        }

        let (idx, _) = best?;
        let takeovers = self.track[idx].takeovers + 1;
        let lease = self.lease_new(idx, now);
        self.track[idx].takeovers = takeovers;
        Some(lease)
    }

    /// `(cursor, end)` of a block. `end` can shrink while the block is running
    /// because another connection may have split it.
    pub fn range(&self, idx: usize) -> Option<(u64, u64)> {
        self.blocks.get(idx).map(|b| (b.cursor, b.end))
    }

    /// The lease is still valid: the block was not taken over or released.
    pub fn owns(&self, lease: Lease) -> bool {
        self.track.get(lease.idx).is_some_and(|t| t.gen == lease.gen)
            && self.active.contains(&lease.idx)
    }

    /// Records written data. Ignored for a lease that was taken over.
    pub fn advance(&mut self, lease: Lease, new_cursor: u64, now: Instant) {
        if !self.owns(lease) {
            return;
        }
        let Some(b) = self.blocks.get_mut(lease.idx) else {
            return;
        };
        if new_cursor > b.cursor {
            b.cursor = new_cursor;
            let t = &mut self.track[lease.idx];
            if !t.moved {
                t.moved = true;
                let wait = now.saturating_duration_since(t.since).as_secs_f64();
                self.first_byte = Some(match self.first_byte {
                    Some(old) => 0.7 * old + 0.3 * wait,
                    None => wait,
                });
            }
            t.last_move = now;
        }
        if b.cursor > b.end {
            b.done = true;
        }
    }

    /// The connection is done with the block (finished, failed or cancelled).
    pub fn release(&mut self, lease: Lease, now: Instant) {
        if !self.owns(lease) {
            return;
        }
        // A finished block tells what speed a connection can reach.
        if let Some(rate) = self.rate_since_claim(lease.idx, now, Duration::from_millis(50)) {
            if self.remaining(lease.idx) == 0 && rate > 0.0 {
                self.done_rate = if self.done_rate > 0.0 {
                    0.5 * self.done_rate + 0.5 * rate
                } else {
                    rate
                };
            }
        }
        self.active.remove(&lease.idx);
        self.track[lease.idx].gen += 1; // the lease is over
        if let Some(b) = self.blocks.get_mut(lease.idx) {
            if b.cursor > b.end {
                b.done = true;
            } else if !b.done {
                // Given back unfinished (a failed connection): someone else can take it.
                self.queue.push_back(lease.idx);
            }
        }
    }

    pub fn downloaded(&self) -> u64 {
        self.blocks
            .iter()
            .map(|b| b.cursor.saturating_sub(b.start).min(b.end - b.start + 1))
            .sum()
    }

    pub fn is_complete(&self) -> bool {
        self.blocks.iter().all(|b| b.done || b.cursor > b.end)
    }

    pub fn active_count(&self) -> usize {
        self.active.len()
    }

    #[cfg(test)]
    pub fn pending_count(&self) -> usize {
        self.queue.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: u64 = 1024 * 1024;

    fn assert_tiles(blocks: &[BlockState], total: u64) {
        let mut sorted: Vec<&BlockState> = blocks.iter().collect();
        sorted.sort_by_key(|b| b.start);
        let mut expected = 0u64;
        for b in sorted {
            assert_eq!(b.start, expected, "gap or overlap before block {}", b.id);
            assert!(b.end >= b.start);
            expected = b.end + 1;
        }
        assert_eq!(expected, total, "blocks do not cover the whole file");
    }

    fn one_block(total: u64) -> SegState {
        SegState::new(vec![BlockState {
            id: 0,
            start: 0,
            end: total - 1,
            cursor: 0,
            done: false,
        }])
    }

    fn got(c: Claim) -> Lease {
        match c {
            Claim::Got(l) => l,
            other => panic!("expected a block, got {other:?}"),
        }
    }

    #[test]
    fn build_blocks_tiles_the_file_for_many_sizes() {
        for &total in &[
            1u64,
            1000,
            MIB - 1,
            MIB,
            MIB + 1,
            10 * MIB,
            333 * MIB + 17,
            10 * 1024 * MIB,
            u32::MAX as u64 + 12345,
        ] {
            for conns in [1usize, 4, 8, 16, 32, 100] {
                let blocks = build_blocks(total, conns);
                assert!(!blocks.is_empty());
                assert!(blocks.len() <= conns.min(MAX_CONNECTIONS), "{total} {conns}");
                assert_tiles(&blocks, total);
                for (i, b) in blocks.iter().enumerate() {
                    assert_eq!(b.id, i);
                    assert_eq!(b.cursor, b.start);
                    assert!(!b.done);
                }
            }
        }
        assert!(build_blocks(0, 8).is_empty());
    }

    #[test]
    fn one_block_per_connection_for_big_files() {
        assert_eq!(build_blocks(800 * MIB, 8).len(), 8);
        assert_eq!(build_blocks(800 * MIB, 32).len(), 32);
    }

    #[test]
    fn small_files_do_not_get_tiny_blocks() {
        let blocks = build_blocks(3 * MIB, 16);
        assert!(blocks.len() <= 3);
        assert!(blocks.iter().all(|b| b.end - b.start + 1 >= MIB || b.end == 3 * MIB - 1));
    }

    #[test]
    fn claim_is_fifo_then_waits_then_is_done() {
        let now = Instant::now();
        let mut s = SegState::new(build_blocks(3 * MIB, 4));
        let n = s.blocks.len();
        let mut leases = Vec::new();
        for expected in 0..n {
            let l = got(s.claim(now));
            assert_eq!(l.idx, expected);
            leases.push(l);
        }
        // Every running block is smaller than 2 * MIN_SPLIT_PART and nobody is slow yet.
        assert_eq!(s.claim(now), Claim::Wait);
        for l in leases {
            let (_, end) = s.range(l.idx).unwrap();
            s.advance(l, end + 1, now);
            s.release(l, now);
        }
        assert_eq!(s.claim(now), Claim::Done);
        assert!(s.is_complete());
    }

    #[test]
    fn idle_worker_splits_the_largest_running_block() {
        let now = Instant::now();
        let total = 100 * MIB;
        let mut s = one_block(total);
        assert_eq!(got(s.claim(now)).idx, 0);
        let second = got(s.claim(now));
        assert_eq!(second.idx, 1);
        assert_eq!(s.blocks.len(), 2);
        assert_eq!(s.blocks[1].id, 1);
        assert_eq!(s.blocks[0].end + 1, s.blocks[1].start);
        assert_eq!(s.blocks[1].end, total - 1);
        assert_tiles(&s.blocks, total);
        assert_eq!(s.active_count(), 2);

        // A third worker splits again (the larger half).
        assert_eq!(got(s.claim(now)).idx, 2);
        assert_tiles(&s.blocks, total);
    }

    #[test]
    fn split_point_respects_the_current_cursor() {
        let now = Instant::now();
        let total = 64 * MIB;
        let mut s = one_block(total);
        let l = got(s.claim(now));
        s.advance(l, 40 * MIB, now);
        let idx = got(s.claim(now)).idx;
        // The new block must start strictly after what is already written.
        assert!(s.blocks[idx].start > 40 * MIB);
        assert_eq!(s.blocks[0].end + 1, s.blocks[idx].start);
        assert_tiles(&s.blocks, total);
    }

    #[test]
    fn nearly_finished_blocks_are_not_split() {
        let now = Instant::now();
        let total = 64 * MIB;
        let mut s = one_block(total);
        let l = got(s.claim(now));
        s.advance(l, total - MIB, now); // 1 MiB left
        assert_eq!(s.claim(now), Claim::Wait);
    }

    #[test]
    fn a_fast_owner_about_to_finish_is_not_split() {
        let t0 = Instant::now();
        let total = 64 * MIB;
        let mut s = one_block(total);
        let l = got(s.claim(t0));
        // 60 MiB in 1.2 s (50 MiB/s): the last 4 MiB take 80 ms, less than a new request.
        s.advance(l, 1, t0 + Duration::from_millis(150));
        let t = t0 + Duration::from_millis(1200);
        s.advance(l, 60 * MIB, t);
        assert_eq!(s.claim(t), Claim::Wait);
    }

    #[test]
    fn downloaded_counts_progress_and_split_does_not_change_it() {
        let now = Instant::now();
        let total = 50 * MIB;
        let mut s = one_block(total);
        let l = got(s.claim(now));
        s.advance(l, 10 * MIB, now);
        let before = s.downloaded();
        assert_eq!(before, 10 * MIB);

        let split = got(s.claim(now));
        assert_eq!(split.idx, 1);
        assert_eq!(s.blocks.len(), 2);
        assert_eq!(s.downloaded(), before, "splitting must not change progress");
    }

    #[test]
    fn resume_only_queues_unfinished_blocks() {
        let mut blocks = build_blocks(8 * MIB, 4);
        blocks[0].cursor = blocks[0].end + 1;
        blocks[0].done = true;
        blocks[1].cursor += 1000;
        let s = SegState::new(blocks);
        assert_eq!(s.pending_count(), s.blocks.len() - 1);
    }

    /// Two connections on 3 MiB: one at 4 MiB/s, one at 100 KiB/s.
    fn fast_and_slow(t0: Instant) -> (SegState, Lease, Lease) {
        let mut s = SegState::new(build_blocks(3 * MIB, 3));
        let fast = got(s.claim(t0));
        let slow = got(s.claim(t0));
        let third = got(s.claim(t0));
        let first = t0 + Duration::from_millis(100);
        s.advance(fast, 1, first);
        s.advance(slow, MIB + 1, first);
        s.advance(third, 2 * MIB + 1, first);
        // After 0.35 s the fast ones are done (1 MiB at ~4 MiB/s)…
        let t = t0 + Duration::from_millis(350);
        s.advance(fast, MIB, t);
        s.release(fast, t);
        s.advance(third, 3 * MIB, t);
        s.release(third, t);
        // …the slow one got 100 KiB/s.
        s.advance(slow, MIB + 35 * 1024, t);
        (s, slow, fast)
    }

    #[test]
    fn a_far_slower_connection_is_taken_over() {
        let t0 = Instant::now();
        let (mut s, slow, _) = fast_and_slow(t0);
        // Too early to judge the slow one.
        assert_eq!(s.claim(t0 + Duration::from_millis(400)), Claim::Wait);

        let t = t0 + Duration::from_millis(1100);
        s.advance(slow, MIB + 110 * 1024, t);
        let new = got(s.claim(t));
        assert_eq!(new.idx, slow.idx, "the rest of the slow block is taken over");
        assert!(!s.owns(slow), "the old connection lost the block");
        assert!(s.owns(new));
        assert_eq!(s.range(new.idx).unwrap().0, MIB + 110 * 1024, "it continues where the old one was");

        // The old connection's late data is ignored, and its release changes nothing.
        s.advance(slow, MIB + 500 * 1024, t);
        assert_eq!(s.range(new.idx).unwrap().0, MIB + 110 * 1024);
        s.release(slow, t);
        assert!(s.owns(new));
        assert_eq!(s.active_count(), 1);

        let (_, end) = s.range(new.idx).unwrap();
        s.advance(new, end + 1, t + Duration::from_millis(500));
        s.release(new, t + Duration::from_millis(500));
        assert_eq!(s.claim(t + Duration::from_millis(500)), Claim::Done);
        assert!(s.is_complete());
        assert_eq!(s.downloaded(), 3 * MIB);
    }

    #[test]
    fn a_silent_connection_is_taken_over() {
        let t0 = Instant::now();
        let mut s = SegState::new(build_blocks(2 * MIB, 2));
        let a = got(s.claim(t0));
        let b = got(s.claim(t0));
        s.advance(a, 1, t0 + Duration::from_millis(100));
        s.advance(a, MIB, t0 + Duration::from_millis(400));
        s.release(a, t0 + Duration::from_millis(400));
        // Fast at first, then nothing more.
        s.advance(b, MIB + 1, t0 + Duration::from_millis(100));
        s.advance(b, MIB + 900 * 1024, t0 + Duration::from_millis(300));
        assert_eq!(s.claim(t0 + Duration::from_millis(1500)), Claim::Wait);
        let new = got(s.claim(t0 + Duration::from_millis(2400)));
        assert_eq!(new.idx, b.idx);
        assert!(!s.owns(b));
    }

    #[test]
    fn nobody_is_taken_over_when_the_server_is_slow_for_everyone() {
        let t0 = Instant::now();
        let mut s = SegState::new(build_blocks(2 * MIB, 4));
        let _a = got(s.claim(t0));
        let _b = got(s.claim(t0));
        // Nothing arrived anywhere for 10 s: a new request would wait just the same.
        assert_eq!(s.claim(t0 + Duration::from_secs(10)), Claim::Wait);
    }

    #[test]
    fn equally_fast_connections_are_left_alone() {
        let t0 = Instant::now();
        let mut s = SegState::new(build_blocks(8 * MIB, 4));
        let leases: Vec<Lease> = (0..4).map(|_| got(s.claim(t0))).collect();
        for (k, l) in leases.iter().enumerate() {
            s.advance(*l, s.blocks[l.idx].start + 1, t0 + Duration::from_millis(100));
            // All at ~1 MiB/s; block 0 finishes first.
            let done = if k == 0 { 2 * MIB } else { 2 * MIB - 300 * 1024 };
            s.advance(*l, s.blocks[l.idx].start + done, t0 + Duration::from_secs(2));
        }
        s.release(leases[0], t0 + Duration::from_secs(2));
        // The others need 0.3 s more: not worth a new request.
        assert_eq!(s.claim(t0 + Duration::from_secs(2)), Claim::Wait);
    }

    #[test]
    fn a_block_is_not_passed_around_forever() {
        let t0 = Instant::now();
        let mut s = SegState::new(build_blocks(2 * MIB, 2));
        let a = got(s.claim(t0));
        let b = got(s.claim(t0));
        s.advance(a, 1, t0 + Duration::from_millis(100));
        s.advance(a, MIB, t0 + Duration::from_millis(400));
        s.release(a, t0 + Duration::from_millis(400));
        let _ = b;
        let mut t = t0;
        let mut takeovers = 0;
        for _ in 0..20 {
            t += Duration::from_secs(3);
            if let Claim::Got(l) = s.claim(t) {
                assert_eq!(l.idx, 1);
                takeovers += 1;
            }
        }
        assert_eq!(takeovers, MAX_TAKEOVERS as usize);
    }

    #[test]
    fn a_failed_connection_gives_its_block_back() {
        let now = Instant::now();
        let mut s = SegState::new(build_blocks(2 * MIB, 1));
        let a = got(s.claim(now));
        s.advance(a, 1000, now);
        s.release(a, now); // unfinished
        assert_eq!(s.pending_count(), 1);
        let again = got(s.claim(now));
        assert_eq!(again.idx, a.idx);
        assert_eq!(s.range(again.idx).unwrap().0, 1000);
    }

    #[test]
    fn simulated_workers_always_finish_with_exact_coverage() {
        // Deterministic pseudo-random "network": workers advance by uneven steps,
        // some of them very slowly, so splits and take-overs both happen.
        for total in [5 * MIB, 37 * MIB + 123, 200 * MIB] {
            for conns in [1usize, 3, 8] {
                let mut s = SegState::new(build_blocks(total, conns));
                let mut running: Vec<Lease> = Vec::new();
                let mut seed = 12345u64 ^ total ^ conns as u64;
                let mut now = Instant::now();
                let mut steps = 0;

                loop {
                    now += Duration::from_millis(50);
                    while running.len() < conns {
                        match s.claim(now) {
                            Claim::Got(l) => running.push(l),
                            Claim::Wait | Claim::Done => break,
                        }
                    }
                    running.retain(|l| s.owns(*l));
                    if running.is_empty() {
                        match s.claim(now) {
                            Claim::Done => break,
                            Claim::Got(l) => running.push(l),
                            Claim::Wait => {}
                        }
                        continue;
                    }
                    seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
                    let pick = (seed >> 33) as usize % running.len();
                    let l = running[pick];
                    let (cursor, end) = s.range(l.idx).unwrap();
                    let slow = l.idx % 5 == 1;
                    let step = if slow { (seed >> 40) % 4096 + 1 } else { ((seed >> 20) % (3 * MIB)) + 1 };
                    s.advance(l, (cursor + step).min(end + 1), now);
                    if s.range(l.idx).map(|(c, e)| c > e).unwrap() {
                        s.release(l, now);
                        running.swap_remove(pick);
                    }
                    steps += 1;
                    assert!(steps < 200_000, "simulation did not terminate");
                }

                assert!(s.is_complete(), "total={total} conns={conns}");
                assert_eq!(s.downloaded(), total);
                assert_tiles(&s.blocks, total);
            }
        }
    }
}
