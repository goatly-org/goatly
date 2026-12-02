//! An experiment (docs/experiments-wasm-scheduling.md in the repository): the query workers' work
//! queue in a shared memory. Workers take their batches themselves, with atomics, instead of one
//! message round trip per batch through the main thread; the main thread reads who holds what when
//! a worker dies.
//!
//! One `Sched` per run, allocated by the main thread and reached by every thread through its
//! address. Its state is atomics only: no lock a terminated thread could hold, and a thread that
//! is stopped anywhere inside `take` leaves a state the main thread can recover from.
//!
//! - `owner[i]` (u16) is the truth about item `i`: FREE, a seat (the worker that holds it), a retry
//!   mark (it waits to be built again, by attempt level) or DONE. A worker claims an item with one
//!   compare-and-swap FREE → seat (or mark → seat); the main thread sets marks and DONE.
//! - A seat is one worker thread's number in this run, never reused: a replacement of a worker gets
//!   a new one, so the items of a thread that is being stopped can't be confused with its
//!   successor's.
//! - `cursor` is only a hint where the free items start.
//! - A worker's record holds its claim in flight (the items it is building now – the suspects when
//!   it runs out of memory) and what the main thread's governor reads about it.
//!
//! Stopping a worker: the main thread sets the seat's STOP flag (`take` then returns nothing),
//! collects what the seat holds (`held`) and collects again once the thread is gone – a `take`
//! that raced with the flag may have claimed a few more items.

use std::sync::atomic::{AtomicU16, AtomicU32, Ordering::SeqCst};

/// attempt levels of the retry marks (the batch sizes 50, 10, 1 of the pool)
pub const LEVELS: usize = 3;
/// the most items of one claim
pub const CLAIM_MAX: usize = 64;
/// the most seats of a run (the first is 1)
pub const SEATS: usize = 1024;

/// how long `stop` waits for a take in progress (a take is microseconds; this is milliseconds)
const STOP_SPINS: u32 = 2_000_000;

pub const FREE: u16 = 0;
pub const DONE: u16 = 0xFFFF;
/// a retry mark is RETRY + level
pub const RETRY: u16 = 0xFFF0;

/// the u32 slots of a worker's record (JS reads and writes them through an Int32Array)
pub mod rec {
    /// set by the main thread: the seat takes nothing any more
    pub const STOP: usize = 0;
    /// what the worker does: 0 idle, 1 queries, 2 renders buffered pages
    pub const STATE: usize = 1;
    /// items of its claim in flight
    pub const CLAIM_N: usize = 2;
    /// the attempt level of that claim
    pub const LEVEL: usize = 3;
    /// its heap and budget (MB) when it took the claim (written by the worker)
    pub const UNIT_HEAP: usize = 4;
    pub const UNIT_BUDGET: usize = 5;
    /// calls of `take` that returned items, and compare-and-swaps another worker won
    pub const TAKES: usize = 6;
    pub const MISSES: usize = 7;
    /// the worker is inside `take` (see `Sched::stop`)
    pub const TAKING: usize = 8;
    pub const CLAIM: usize = 9;
    pub const SLOTS: usize = CLAIM + super::CLAIM_MAX;
}

#[repr(C)]
pub struct Record {
    pub slots: [AtomicU32; rec::SLOTS],
}

pub struct Sched {
    owner: Box<[AtomicU16]>,
    records: Box<[Record]>,
    /// where the free items start (a hint: items before it are taken)
    cursor: AtomicU32,
    /// items from this index on are not handed out yet (before the bundles exist: the pages that
    /// are only rendered)
    barrier: AtomicU32,
    /// items that wait to be built again, by level (a hint: the marks are the truth)
    retry: [AtomicU32; LEVELS],
    /// the least rung of a worker that may take a level's items
    min_rung: [AtomicU32; LEVELS],
}

impl Sched {
    pub fn new(items: usize) -> Sched {
        Sched {
            owner: (0..items).map(|_| AtomicU16::new(FREE)).collect(),
            records: (0..SEATS)
                .map(|_| Record {
                    slots: [const { AtomicU32::new(0) }; rec::SLOTS],
                })
                .collect(),
            cursor: AtomicU32::new(0),
            barrier: AtomicU32::new(items as u32),
            retry: [const { AtomicU32::new(0) }; LEVELS],
            min_rung: [const { AtomicU32::new(0) }; LEVELS],
        }
    }

    pub fn items(&self) -> usize {
        self.owner.len()
    }

    pub fn record(&self, seat: u32) -> Option<&Record> {
        // (seat 0 is FREE)
        if seat == 0 {
            return None;
        }
        self.records.get(seat as usize)
    }

    /// Claims up to `max[level]` items for `seat` (a worker of `rung`): items that wait to be
    /// built again first, the highest level first, else free ones. Returns `level << 8 | count`
    /// (0: nothing to take now); the items are in the seat's record.
    pub fn take(&self, seat: u32, rung: u32, max: [u32; LEVELS]) -> u32 {
        let Some(record) = self.record(seat) else {
            return 0;
        };
        let r = &record.slots;
        // (TAKING before STOP is read, and `stop` sets STOP before it reads TAKING: either this
        // take sees the flag, or `stop` waits for this take)
        r[rec::TAKING].store(1, SeqCst);
        let taken = if r[rec::STOP].load(SeqCst) != 0 {
            0
        } else {
            self.take_for(seat, r, rung, max)
        };
        r[rec::TAKING].store(0, SeqCst);
        taken
    }

    fn take_for(
        &self,
        seat: u32,
        r: &[AtomicU32; rec::SLOTS],
        rung: u32,
        max: [u32; LEVELS],
    ) -> u32 {
        let me = seat as u16;
        let barrier = (self.barrier.load(SeqCst) as usize).min(self.owner.len());
        let mut taken = 0usize;
        let mut misses = 0u32;
        r[rec::CLAIM_N].store(0, SeqCst);
        let claim = |i: usize, taken: &mut usize| {
            // (the item first, then the count: a thread stopped in between holds an item that is
            // not in its claim – the main thread finds it by its owner)
            r[rec::CLAIM + *taken].store(i as u32, SeqCst);
            *taken += 1;
            r[rec::CLAIM_N].store(*taken as u32, SeqCst);
        };
        for level in (0..LEVELS).rev() {
            if self.retry[level].load(SeqCst) == 0 || rung < self.min_rung[level].load(SeqCst) {
                continue;
            }
            let want = (max[level] as usize).clamp(1, CLAIM_MAX);
            let mark = RETRY + level as u16;
            for (i, o) in self.owner[..barrier].iter().enumerate() {
                if o.load(SeqCst) != mark {
                    continue;
                }
                if o.compare_exchange(mark, me, SeqCst, SeqCst).is_err() {
                    misses += 1;
                    continue;
                }
                self.retry[level].fetch_sub(1, SeqCst);
                claim(i, &mut taken);
                if taken == want {
                    break;
                }
            }
            if taken > 0 {
                return self.taken(r, level, taken, misses);
            }
        }
        let want = (max[0] as usize).clamp(1, CLAIM_MAX);
        let mut i = self.cursor.load(SeqCst) as usize;
        while taken < want && i < barrier {
            match self.owner[i].compare_exchange(FREE, me, SeqCst, SeqCst) {
                Ok(_) => claim(i, &mut taken),
                Err(_) => misses += 1,
            }
            i += 1;
        }
        self.cursor.fetch_max(i as u32, SeqCst);
        if taken == 0 {
            if misses > 0 {
                r[rec::MISSES].fetch_add(misses, SeqCst);
            }
            return 0;
        }
        self.taken(r, 0, taken, misses)
    }

    fn taken(&self, r: &[AtomicU32; rec::SLOTS], level: usize, n: usize, misses: u32) -> u32 {
        r[rec::LEVEL].store(level as u32, SeqCst);
        r[rec::TAKES].fetch_add(1, SeqCst);
        if misses > 0 {
            r[rec::MISSES].fetch_add(misses, SeqCst);
        }
        ((level as u32) << 8) | n as u32
    }

    /// main thread: `item` waits to be built again at `level` (no live seat holds it)
    pub fn requeue(&self, item: u32, level: u32) {
        let level = (level as usize).min(LEVELS - 1);
        if let Some(o) = self.owner.get(item as usize) {
            o.store(RETRY + level as u16, SeqCst);
            self.retry[level].fetch_add(1, SeqCst);
        }
    }

    /// main thread: `item` is built (or left to the main thread)
    pub fn done(&self, item: u32) {
        if let Some(o) = self.owner.get(item as usize) {
            o.store(DONE, SeqCst);
        }
    }

    /// the next item from `from` on that `seat` holds, -1: none
    pub fn held(&self, seat: u32, from: u32) -> i32 {
        let me = seat as u16;
        let from = (from as usize).min(self.owner.len());
        for (i, o) in self.owner[from..].iter().enumerate() {
            if o.load(SeqCst) == me {
                return (from + i) as i32;
            }
        }
        -1
    }

    /// the next item from `from` on that nobody holds and that is not done (free, or waiting to be
    /// built again), -1: none – what is left when no worker is
    pub fn unowned(&self, from: u32) -> i32 {
        let from = (from as usize).min(self.owner.len());
        for (i, o) in self.owner[from..].iter().enumerate() {
            let v = o.load(SeqCst);
            if v == FREE || (v >= RETRY && v != DONE) {
                return (from + i) as i32;
            }
        }
        -1
    }

    pub fn set_barrier(&self, index: u32) {
        self.barrier.store(index, SeqCst);
    }

    pub fn set_min_rung(&self, level: u32, rung: u32) {
        if let Some(m) = self.min_rung.get(level as usize) {
            m.store(rung, SeqCst);
        }
    }

    /// Stops a seat (or lets it take again). Returns once a `take` of the seat that was running is
    /// through, so `held` then tells everything the seat holds – false when that take did not
    /// return in time (its thread was terminated inside it, or is not scheduled): collect again
    /// once the thread is gone.
    pub fn stop(&self, seat: u32, stopped: bool) -> bool {
        let Some(record) = self.record(seat) else {
            return true;
        };
        record.slots[rec::STOP].store(stopped as u32, SeqCst);
        if !stopped {
            return true;
        }
        for _ in 0..STOP_SPINS {
            if record.slots[rec::TAKING].load(SeqCst) == 0 {
                return true;
            }
            std::hint::spin_loop();
        }
        false
    }

    /// items not handed out yet, those that wait to be built again included (an estimate while
    /// workers take)
    pub fn pending(&self) -> u32 {
        let fresh = (self.owner.len() as u32).saturating_sub(self.cursor.load(SeqCst));
        fresh + self.retry.iter().map(|r| r.load(SeqCst)).sum::<u32>()
    }
}

/// The raw exports. A `Sched` is addressed by the pointer `goatly_sched_new` returned (every
/// thread's instance runs on the same memory).
#[cfg(target_arch = "wasm32")]
mod exports {
    use super::*;

    fn at<'a>(ptr: u32) -> &'a Sched {
        // SAFETY: a pointer from goatly_sched_new that goatly_sched_free was not called for (the
        // main thread frees it after the workers of the run are gone); `Sched` is atomics only.
        unsafe { &*(ptr as usize as *const Sched) }
    }

    #[no_mangle]
    pub extern "C" fn goatly_sched_new(items: u32) -> u32 {
        Box::into_raw(Box::new(Sched::new(items as usize))) as usize as u32
    }

    #[no_mangle]
    pub extern "C" fn goatly_sched_free(ptr: u32) {
        if ptr != 0 {
            // SAFETY: see `at`; called once per Sched.
            drop(unsafe { Box::from_raw(ptr as usize as *mut Sched) });
        }
    }

    #[no_mangle]
    pub extern "C" fn goatly_sched_take(
        ptr: u32,
        seat: u32,
        rung: u32,
        max0: u32,
        max1: u32,
        max2: u32,
    ) -> u32 {
        at(ptr).take(seat, rung, [max0, max1, max2])
    }

    /// the address of a seat's record (`rec::SLOTS` u32 slots), 0: no such seat
    #[no_mangle]
    pub extern "C" fn goatly_sched_record(ptr: u32, seat: u32) -> u32 {
        at(ptr)
            .record(seat)
            .map_or(0, |r| r as *const Record as usize as u32)
    }

    #[no_mangle]
    pub extern "C" fn goatly_sched_requeue(ptr: u32, item: u32, level: u32) {
        at(ptr).requeue(item, level)
    }

    #[no_mangle]
    pub extern "C" fn goatly_sched_done(ptr: u32, item: u32) {
        at(ptr).done(item)
    }

    #[no_mangle]
    pub extern "C" fn goatly_sched_held(ptr: u32, seat: u32, from: u32) -> i32 {
        at(ptr).held(seat, from)
    }

    #[no_mangle]
    pub extern "C" fn goatly_sched_unowned(ptr: u32, from: u32) -> i32 {
        at(ptr).unowned(from)
    }

    #[no_mangle]
    pub extern "C" fn goatly_sched_set_barrier(ptr: u32, index: u32) {
        at(ptr).set_barrier(index)
    }

    #[no_mangle]
    pub extern "C" fn goatly_sched_set_min_rung(ptr: u32, level: u32, rung: u32) {
        at(ptr).set_min_rung(level, rung)
    }

    #[no_mangle]
    pub extern "C" fn goatly_sched_stop(ptr: u32, seat: u32, stopped: u32) -> u32 {
        at(ptr).stop(seat, stopped != 0) as u32
    }

    #[no_mangle]
    pub extern "C" fn goatly_sched_pending(ptr: u32) -> u32 {
        at(ptr).pending()
    }

    /// the layout JS relies on: `rec::SLOTS << 16 | rec::CLAIM << 8 | CLAIM_MAX`
    #[no_mangle]
    pub extern "C" fn goatly_sched_layout() -> u32 {
        ((rec::SLOTS as u32) << 16) | ((rec::CLAIM as u32) << 8) | CLAIM_MAX as u32
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn claim_of(s: &Sched, seat: u32) -> Vec<u32> {
        let r = &s.record(seat).unwrap().slots;
        (0..r[rec::CLAIM_N].load(SeqCst) as usize)
            .map(|k| r[rec::CLAIM + k].load(SeqCst))
            .collect()
    }

    #[test]
    fn hands_out_every_item_once() {
        let s = Sched::new(10);
        assert_eq!(s.take(1, 0, [4, 4, 1]), 4);
        assert_eq!(claim_of(&s, 1), [0, 1, 2, 3]);
        assert_eq!(s.take(2, 0, [50, 10, 1]), 6);
        assert_eq!(claim_of(&s, 2), [4, 5, 6, 7, 8, 9]);
        assert_eq!(s.take(1, 0, [4, 4, 1]), 0);
        assert!(claim_of(&s, 1).is_empty());
        assert_eq!(s.pending(), 0);
        assert_eq!(s.held(1, 0), 0);
        assert_eq!(s.held(1, 4), -1);
        assert_eq!(s.held(2, 0), 4);
    }

    #[test]
    fn the_barrier_holds_back_the_pages_that_are_only_rendered() {
        let s = Sched::new(10);
        s.set_barrier(3);
        assert_eq!(s.take(1, 0, [50, 10, 1]), 3);
        assert_eq!(s.take(1, 0, [50, 10, 1]), 0);
        assert_eq!(s.pending(), 7);
        s.set_barrier(10);
        assert_eq!(s.take(1, 0, [50, 10, 1]), 7);
    }

    #[test]
    fn items_built_again_come_first_by_level_and_rung() {
        let s = Sched::new(8);
        assert_eq!(s.take(1, 0, [4, 4, 1]), 4);
        // seat 1 died: 0 and 1 were its batch (a counted try), 2 and 3 it had buffered
        assert!(s.stop(1, true));
        assert_eq!(s.take(1, 0, [4, 4, 1]), 0);
        s.requeue(0, 1);
        s.requeue(1, 1);
        s.requeue(2, 0);
        s.requeue(3, 0);
        assert_eq!(s.pending(), 8);
        // a worker of rung 1 exists: level 1 waits for it
        s.set_min_rung(1, 1);
        assert_eq!(s.take(2, 0, [4, 1, 1]), 2);
        assert_eq!(claim_of(&s, 2), [2, 3]);
        assert_eq!(s.take(3, 1, [4, 1, 1]), 1 << 8 | 1);
        assert_eq!(claim_of(&s, 3), [0]);
        assert_eq!(s.take(3, 1, [4, 1, 1]), 1 << 8 | 1);
        assert_eq!(claim_of(&s, 3), [1]);
        assert_eq!(s.take(3, 1, [4, 1, 1]), 4);
        assert_eq!(claim_of(&s, 3), [4, 5, 6, 7]);
        for i in 0..8 {
            assert_eq!(s.unowned(0), -1, "item {i}");
            s.done(i);
        }
        assert_eq!(s.held(2, 0), -1);
        assert_eq!(s.held(3, 0), -1);
    }

    #[test]
    fn what_is_left_without_workers() {
        let s = Sched::new(6);
        assert_eq!(s.take(1, 0, [2, 2, 1]), 2);
        s.done(0);
        s.requeue(1, 2);
        let mut left = Vec::new();
        let mut i = s.unowned(0);
        while i >= 0 {
            left.push(i);
            i = s.unowned(i as u32 + 1);
        }
        assert_eq!(left, [1, 2, 3, 4, 5]);
    }

    #[test]
    fn threads_take_every_item_exactly_once() {
        const ITEMS: usize = 200_000;
        const THREADS: u32 = 8;
        let s = Arc::new(Sched::new(ITEMS));
        let handles: Vec<_> = (1..=THREADS)
            .map(|seat| {
                let s = Arc::clone(&s);
                std::thread::spawn(move || {
                    let mut mine = Vec::new();
                    loop {
                        let n = s.take(seat, 0, [1 + seat * 7, 10, 1]) & 0xFF;
                        if n == 0 {
                            break;
                        }
                        mine.extend(claim_of(&s, seat));
                    }
                    mine
                })
            })
            .collect();
        let mut seen = vec![0u8; ITEMS];
        for h in handles {
            for i in h.join().unwrap() {
                seen[i as usize] += 1;
            }
        }
        assert!(seen.iter().all(|&n| n == 1));
        assert_eq!(s.pending(), 0);
    }

    #[test]
    fn a_stopped_seat_loses_nothing() {
        // seats take while the "main thread" stops one of them and hands its items out again
        const ITEMS: usize = 50_000;
        let s = Arc::new(Sched::new(ITEMS));
        let over = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let worker = |seat: u32| {
            let s = Arc::clone(&s);
            let over = Arc::clone(&over);
            std::thread::spawn(move || {
                let mut built = Vec::new();
                loop {
                    let n = s.take(seat, 0, [16, 10, 1]) & 0xFF;
                    if n == 0 {
                        if s.record(seat).unwrap().slots[rec::STOP].load(SeqCst) != 0
                            || over.load(SeqCst)
                        {
                            break;
                        }
                        std::thread::yield_now();
                        continue;
                    }
                    // (seat 1 never reports what it took: it "dies" with its items)
                    if seat != 1 {
                        for i in claim_of(&s, seat) {
                            built.push(i);
                            s.done(i);
                        }
                    }
                }
                built
            })
        };
        let victim = worker(1);
        let others: Vec<_> = (2..=4).map(worker).collect();
        std::thread::sleep(std::time::Duration::from_millis(2));
        // (the take in progress is through: one collection finds everything)
        assert!(s.stop(1, true));
        let release = |s: &Sched| {
            let mut n = 0;
            let mut i = s.held(1, 0);
            while i >= 0 {
                s.requeue(i as u32, 0);
                n += 1;
                i = s.held(1, i as u32 + 1);
            }
            n
        };
        let first = release(&s);
        victim.join().unwrap();
        assert_eq!(release(&s), 0, "after {first} released");
        while s.owner.iter().any(|o| o.load(SeqCst) != DONE) {
            std::thread::yield_now();
        }
        over.store(true, SeqCst);
        let mut seen = vec![0u8; ITEMS];
        for h in others {
            for i in h.join().unwrap() {
                seen[i as usize] += 1;
            }
        }
        assert!(seen.iter().all(|&n| n == 1));
    }
}
