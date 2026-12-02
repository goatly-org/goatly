//! A cache bounded by the bytes of its values (as encoded when they came from JS): oldest out
//! first. Nodes loaded by id for page queries are read once each; a bound keeps the engine's
//! memory flat however many pages a thread queries.

use crate::fx::Map;
use crate::val::Str;
use std::collections::VecDeque;

pub struct Bounded<V> {
    map: Map<Str, (V, usize)>,
    order: VecDeque<Str>,
    bytes: usize,
    budget: usize,
}

impl<V: Clone> Bounded<V> {
    pub fn new(budget: usize) -> Self {
        Bounded {
            map: Map::default(),
            order: VecDeque::new(),
            bytes: 0,
            budget,
        }
    }
    pub fn get(&self, k: &[u8]) -> Option<V> {
        self.map.get(k).map(|(v, _)| v.clone())
    }
    pub fn insert(&mut self, k: Str, v: V, bytes: usize) {
        if let Some((_, old)) = self.map.insert(k.clone(), (v, bytes)) {
            self.bytes -= old;
        } else {
            self.order.push_back(k);
        }
        self.bytes += bytes;
        while self.bytes > self.budget {
            let Some(old) = self.order.pop_front() else {
                break;
            };
            if let Some((_, b)) = self.map.remove(&old) {
                self.bytes -= b;
            }
        }
    }
    pub fn remove(&mut self, k: &[u8]) {
        if let Some((_, b)) = self.map.remove(k) {
            self.bytes -= b;
        }
    }
    pub fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.bytes = 0;
    }
    pub fn len(&self) -> usize {
        self.map.len()
    }
    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }
}
