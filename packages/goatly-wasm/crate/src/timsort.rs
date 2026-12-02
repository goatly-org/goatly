//! V8's `Array.prototype.sort` (TimSort, third_party/v8/builtins/array-sort.tq), comparison for
//! comparison: with a comparator that is not consistent – the query engine's `compareAscending`
//! on mixed strings and numbers is not transitive – the order depends on which comparisons the
//! algorithm makes, and goatly's sorts have always been V8's.
//!
//! `cmp(a, b)` is the comparator's sign: < 0 when a sorts before b.

const MIN_GALLOP_WINS: usize = 7;

struct State<'a, T, F: FnMut(&T, &T) -> i32> {
    work: &'a mut [T],
    cmp: F,
    min_gallop: usize,
    /// pending runs: (base, length)
    runs: Vec<(usize, usize)>,
}

fn min_run_length(mut n: usize) -> usize {
    let mut r = 0;
    while n >= 64 {
        r |= n & 1;
        n >>= 1;
    }
    n + r
}

/// where `key` goes in `arr[base..base + len]`: left of equal elements
fn gallop_left<T, F: FnMut(&T, &T) -> i32>(
    cmp: &mut F,
    arr: &[T],
    key: &T,
    base: usize,
    len: usize,
    hint: usize,
) -> usize {
    let mut last_ofs: isize = 0;
    let mut offset: isize = 1;
    let hint_i = hint as isize;
    let len_i = len as isize;
    if cmp(&arr[base + hint], key) < 0 {
        let max_ofs = len_i - hint_i;
        while offset < max_ofs {
            if cmp(&arr[(base as isize + hint_i + offset) as usize], key) >= 0 {
                break;
            }
            last_ofs = offset;
            offset = (offset << 1) + 1;
        }
        if offset > max_ofs {
            offset = max_ofs;
        }
        last_ofs += hint_i;
        offset += hint_i;
    } else {
        let max_ofs = hint_i + 1;
        while offset < max_ofs {
            if cmp(&arr[(base as isize + hint_i - offset) as usize], key) < 0 {
                break;
            }
            last_ofs = offset;
            offset = (offset << 1) + 1;
        }
        if offset > max_ofs {
            offset = max_ofs;
        }
        let tmp = last_ofs;
        last_ofs = hint_i - offset;
        offset = hint_i - tmp;
    }
    last_ofs += 1;
    while last_ofs < offset {
        let m = last_ofs + ((offset - last_ofs) >> 1);
        if cmp(&arr[(base as isize + m) as usize], key) < 0 {
            last_ofs = m + 1;
        } else {
            offset = m;
        }
    }
    offset as usize
}

/// where `key` goes in `arr[base..base + len]`: right of equal elements
fn gallop_right<T, F: FnMut(&T, &T) -> i32>(
    cmp: &mut F,
    arr: &[T],
    key: &T,
    base: usize,
    len: usize,
    hint: usize,
) -> usize {
    let mut last_ofs: isize = 0;
    let mut offset: isize = 1;
    let hint_i = hint as isize;
    let len_i = len as isize;
    if cmp(key, &arr[base + hint]) < 0 {
        let max_ofs = hint_i + 1;
        while offset < max_ofs {
            if cmp(key, &arr[(base as isize + hint_i - offset) as usize]) >= 0 {
                break;
            }
            last_ofs = offset;
            offset = (offset << 1) + 1;
        }
        if offset > max_ofs {
            offset = max_ofs;
        }
        let tmp = last_ofs;
        last_ofs = hint_i - offset;
        offset = hint_i - tmp;
    } else {
        let max_ofs = len_i - hint_i;
        while offset < max_ofs {
            if cmp(key, &arr[(base as isize + hint_i + offset) as usize]) < 0 {
                break;
            }
            last_ofs = offset;
            offset = (offset << 1) + 1;
        }
        if offset > max_ofs {
            offset = max_ofs;
        }
        last_ofs += hint_i;
        offset += hint_i;
    }
    last_ofs += 1;
    while last_ofs < offset {
        let m = last_ofs + ((offset - last_ofs) >> 1);
        if cmp(key, &arr[(base as isize + m) as usize]) < 0 {
            offset = m;
        } else {
            last_ofs = m + 1;
        }
    }
    offset as usize
}

impl<T: Clone, F: FnMut(&T, &T) -> i32> State<'_, T, F> {
    fn count_and_make_run(&mut self, low: usize, high: usize) -> usize {
        if high - low == 1 {
            return 1;
        }
        let mut run = 2;
        let mut order = (self.cmp)(&self.work[low + 1], &self.work[low]);
        let descending = order < 0;
        let mut prev = low + 1;
        for idx in low + 2..high {
            order = (self.cmp)(&self.work[idx], &self.work[prev]);
            if descending {
                if order >= 0 {
                    break;
                }
            } else if order < 0 {
                break;
            }
            prev = idx;
            run += 1;
        }
        if descending {
            self.work[low..low + run].reverse();
        }
        run
    }

    fn binary_insertion_sort(&mut self, low: usize, start: usize, high: usize) {
        for start in start..high {
            let pivot = self.work[start].clone();
            let mut left = low;
            let mut right = start;
            while left < right {
                let mid = left + ((right - left) >> 1);
                if (self.cmp)(&pivot, &self.work[mid]) < 0 {
                    right = mid;
                } else {
                    left = mid + 1;
                }
            }
            let mut p = start;
            while p > left {
                self.work[p] = self.work[p - 1].clone();
                p -= 1;
            }
            self.work[left] = pivot;
        }
    }

    fn invariant(&self, n: usize) -> bool {
        if n < 2 {
            return true;
        }
        self.runs[n - 2].1 > self.runs[n - 1].1 + self.runs[n].1
    }

    fn merge_collapse(&mut self) {
        while self.runs.len() > 1 {
            let mut n = self.runs.len() - 2;
            if !self.invariant(n + 1) || !self.invariant(n) {
                if self.runs[n - 1].1 < self.runs[n + 1].1 {
                    n -= 1;
                }
                self.merge_at(n);
            } else if self.runs[n].1 <= self.runs[n + 1].1 {
                self.merge_at(n);
            } else {
                break;
            }
        }
    }

    fn merge_force_collapse(&mut self) {
        while self.runs.len() > 1 {
            let mut n = self.runs.len() - 2;
            if n > 0 && self.runs[n - 1].1 < self.runs[n + 1].1 {
                n -= 1;
            }
            self.merge_at(n);
        }
    }

    fn merge_at(&mut self, i: usize) {
        let (mut base_a, mut len_a) = self.runs[i];
        let (base_b, mut len_b) = self.runs[i + 1];
        self.runs[i].1 = len_a + len_b;
        self.runs.remove(i + 1);
        let key = self.work[base_b].clone();
        let k = gallop_right(&mut self.cmp, self.work, &key, base_a, len_a, 0);
        base_a += k;
        len_a -= k;
        if len_a == 0 {
            return;
        }
        let key = self.work[base_a + len_a - 1].clone();
        len_b = gallop_left(&mut self.cmp, self.work, &key, base_b, len_b, len_b - 1);
        if len_b == 0 {
            return;
        }
        if len_a <= len_b {
            self.merge_low(base_a, len_a, base_b, len_b);
        } else {
            self.merge_high(base_a, len_a, base_b, len_b);
        }
    }

    fn merge_low(&mut self, base_a: usize, mut len_a: usize, base_b: usize, mut len_b: usize) {
        let temp: Vec<T> = self.work[base_a..base_a + len_a].to_vec();
        let mut dest = base_a;
        let mut ct = 0usize;
        let mut cb = base_b;
        self.work[dest] = self.work[cb].clone();
        dest += 1;
        cb += 1;
        // (labels of the Torque code: Succeed / CopyB)
        let copy_b: bool = 'merge: {
            len_b -= 1;
            if len_b == 0 {
                break 'merge false;
            }
            if len_a == 1 {
                break 'merge true;
            }
            let mut min_gallop = self.min_gallop;
            loop {
                let mut wins_a = 0usize;
                let mut wins_b = 0usize;
                loop {
                    if (self.cmp)(&self.work[cb], &temp[ct]) < 0 {
                        self.work[dest] = self.work[cb].clone();
                        dest += 1;
                        cb += 1;
                        wins_b += 1;
                        len_b -= 1;
                        wins_a = 0;
                        if len_b == 0 {
                            break 'merge false;
                        }
                        if wins_b >= min_gallop {
                            break;
                        }
                    } else {
                        self.work[dest] = temp[ct].clone();
                        dest += 1;
                        ct += 1;
                        wins_a += 1;
                        len_a -= 1;
                        wins_b = 0;
                        if len_a == 1 {
                            break 'merge true;
                        }
                        if wins_a >= min_gallop {
                            break;
                        }
                    }
                }
                min_gallop += 1;
                let mut first = true;
                while wins_a >= MIN_GALLOP_WINS || wins_b >= MIN_GALLOP_WINS || first {
                    first = false;
                    min_gallop = min_gallop.saturating_sub(1).max(1);
                    self.min_gallop = min_gallop;
                    let key = self.work[cb].clone();
                    wins_a = gallop_right(&mut self.cmp, &temp, &key, ct, len_a, 0);
                    if wins_a > 0 {
                        for k in 0..wins_a {
                            self.work[dest + k] = temp[ct + k].clone();
                        }
                        dest += wins_a;
                        ct += wins_a;
                        len_a -= wins_a;
                        if len_a == 1 {
                            break 'merge true;
                        }
                        if len_a == 0 {
                            break 'merge false;
                        }
                    }
                    self.work[dest] = self.work[cb].clone();
                    dest += 1;
                    cb += 1;
                    len_b -= 1;
                    if len_b == 0 {
                        break 'merge false;
                    }
                    let key = temp[ct].clone();
                    wins_b = gallop_left(&mut self.cmp, self.work, &key, cb, len_b, 0);
                    if wins_b > 0 {
                        for k in 0..wins_b {
                            self.work[dest + k] = self.work[cb + k].clone();
                        }
                        dest += wins_b;
                        cb += wins_b;
                        len_b -= wins_b;
                        if len_b == 0 {
                            break 'merge false;
                        }
                    }
                    self.work[dest] = temp[ct].clone();
                    dest += 1;
                    ct += 1;
                    len_a -= 1;
                    if len_a == 1 {
                        break 'merge true;
                    }
                }
                min_gallop += 1;
                self.min_gallop = min_gallop;
            }
        };
        if copy_b {
            for k in 0..len_b {
                self.work[dest + k] = self.work[cb + k].clone();
            }
            self.work[dest + len_b] = temp[ct].clone();
        } else if len_a > 0 {
            for k in 0..len_a {
                self.work[dest + k] = temp[ct + k].clone();
            }
        }
    }

    fn merge_high(&mut self, base_a: usize, mut len_a: usize, base_b: usize, mut len_b: usize) {
        let temp: Vec<T> = self.work[base_b..base_b + len_b].to_vec();
        let mut dest = (base_b + len_b - 1) as isize;
        let mut ct = (len_b - 1) as isize;
        let mut ca = (base_a + len_a - 1) as isize;
        let w = |x: isize| x as usize;
        self.work[w(dest)] = self.work[w(ca)].clone();
        dest -= 1;
        ca -= 1;
        // (labels of the Torque code: Succeed / CopyA)
        let copy_a: bool = 'merge: {
            len_a -= 1;
            if len_a == 0 {
                break 'merge false;
            }
            if len_b == 1 {
                break 'merge true;
            }
            let mut min_gallop = self.min_gallop;
            loop {
                let mut wins_a = 0usize;
                let mut wins_b = 0usize;
                loop {
                    if (self.cmp)(&temp[w(ct)], &self.work[w(ca)]) < 0 {
                        self.work[w(dest)] = self.work[w(ca)].clone();
                        dest -= 1;
                        ca -= 1;
                        wins_a += 1;
                        len_a -= 1;
                        wins_b = 0;
                        if len_a == 0 {
                            break 'merge false;
                        }
                        if wins_a >= min_gallop {
                            break;
                        }
                    } else {
                        self.work[w(dest)] = temp[w(ct)].clone();
                        dest -= 1;
                        ct -= 1;
                        wins_b += 1;
                        len_b -= 1;
                        wins_a = 0;
                        if len_b == 1 {
                            break 'merge true;
                        }
                        if wins_b >= min_gallop {
                            break;
                        }
                    }
                }
                min_gallop += 1;
                let mut first = true;
                while wins_a >= MIN_GALLOP_WINS || wins_b >= MIN_GALLOP_WINS || first {
                    first = false;
                    min_gallop = min_gallop.saturating_sub(1).max(1);
                    self.min_gallop = min_gallop;
                    let key = temp[w(ct)].clone();
                    let k = gallop_right(&mut self.cmp, self.work, &key, base_a, len_a, len_a - 1);
                    wins_a = len_a - k;
                    if wins_a > 0 {
                        dest -= wins_a as isize;
                        ca -= wins_a as isize;
                        for j in (0..wins_a).rev() {
                            self.work[w(dest + 1) + j] = self.work[w(ca + 1) + j].clone();
                        }
                        len_a -= wins_a;
                        if len_a == 0 {
                            break 'merge false;
                        }
                    }
                    self.work[w(dest)] = temp[w(ct)].clone();
                    dest -= 1;
                    ct -= 1;
                    len_b -= 1;
                    if len_b == 1 {
                        break 'merge true;
                    }
                    let key = self.work[w(ca)].clone();
                    let k = gallop_left(&mut self.cmp, &temp, &key, 0, len_b, len_b - 1);
                    wins_b = len_b - k;
                    if wins_b > 0 {
                        dest -= wins_b as isize;
                        ct -= wins_b as isize;
                        for j in 0..wins_b {
                            self.work[w(dest + 1) + j] = temp[w(ct + 1) + j].clone();
                        }
                        len_b -= wins_b;
                        if len_b == 1 {
                            break 'merge true;
                        }
                        if len_b == 0 {
                            break 'merge false;
                        }
                    }
                    self.work[w(dest)] = self.work[w(ca)].clone();
                    dest -= 1;
                    ca -= 1;
                    len_a -= 1;
                    if len_a == 0 {
                        break 'merge false;
                    }
                }
                min_gallop += 1;
                self.min_gallop = min_gallop;
            }
        };
        if copy_a {
            dest -= len_a as isize;
            ca -= len_a as isize;
            for j in (0..len_a).rev() {
                self.work[w(dest + 1) + j] = self.work[w(ca + 1) + j].clone();
            }
            self.work[w(dest)] = temp[w(ct)].clone();
        } else if len_b > 0 {
            let start = w(dest - (len_b as isize - 1));
            for j in 0..len_b {
                self.work[start + j] = temp[j].clone();
            }
        }
    }
}

/// sorts `v` in place as V8's `Array.prototype.sort(cmp)` does
pub fn sort<T: Clone, F: FnMut(&T, &T) -> i32>(v: &mut [T], cmp: F) {
    let n = v.len();
    if n < 2 {
        return;
    }
    let mut st = State {
        work: v,
        cmp,
        min_gallop: MIN_GALLOP_WINS,
        runs: Vec::new(),
    };
    let min_run = min_run_length(n);
    let mut low = 0;
    let mut remaining = n;
    while remaining != 0 {
        let mut run = st.count_and_make_run(low, low + remaining);
        if run < min_run {
            let forced = min_run.min(remaining);
            st.binary_insertion_sort(low, low + run, low + forced);
            run = forced;
        }
        st.runs.push((low, run));
        st.merge_collapse();
        low += run;
        remaining -= run;
    }
    st.merge_force_collapse();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rng(seed: &mut u64) -> u64 {
        *seed ^= *seed << 13;
        *seed ^= *seed >> 7;
        *seed ^= *seed << 17;
        *seed
    }

    #[test]
    fn sorts_stably() {
        let mut seed = 0x2545f4914f6cdd1d;
        for n in [0usize, 1, 2, 5, 31, 32, 63, 64, 65, 200, 1000, 5000] {
            let mut v: Vec<(u64, usize)> = (0..n).map(|i| (rng(&mut seed) % 50, i)).collect();
            let mut expected = v.clone();
            expected.sort_by_key(|x| x.0);
            sort(&mut v, |a, b| (a.0 as i64 - b.0 as i64).signum() as i32);
            assert_eq!(v, expected, "n = {n}");
        }
    }

    #[test]
    fn sorts_runs_and_reversed_runs() {
        let mut v: Vec<i32> = (0..300).rev().chain(0..300).collect();
        sort(&mut v, |a, b| (a - b).signum());
        let mut expected = v.clone();
        expected.sort();
        assert_eq!(v, expected);
    }
}
