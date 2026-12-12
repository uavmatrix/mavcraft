//! A small least-recently-used cache of tiles in memory, bounded in bytes.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use crate::TileId;

#[derive(Clone)]
pub struct MemTile {
    pub data: Arc<Vec<u8>>,
    pub ctype: Arc<str>,
    pub expires: i64,
}

#[derive(Default)]
pub struct MemCache {
    map: HashMap<TileId, (MemTile, u64)>,
    order: BTreeMap<u64, TileId>,
    tick: u64,
    bytes: usize,
    limit: usize,
}

impl MemCache {
    pub fn new(limit: usize) -> Self {
        MemCache {
            limit,
            ..Default::default()
        }
    }

    pub fn set_limit(&mut self, limit: usize) {
        self.limit = limit;
        self.trim();
    }

    pub fn get(&mut self, id: &TileId) -> Option<MemTile> {
        self.tick += 1;
        let tick = self.tick;
        let (tile, t) = self.map.get_mut(id)?;
        self.order.remove(t);
        *t = tick;
        self.order.insert(tick, id.clone());
        Some(tile.clone())
    }

    /// Whether the tile is held, without counting as a use.
    pub fn contains(&self, id: &TileId) -> bool {
        self.map.contains_key(id)
    }

    pub fn put(&mut self, id: TileId, tile: MemTile) {
        let size = tile.data.len();
        if size > self.limit {
            return;
        }
        self.remove(&id);
        self.tick += 1;
        self.order.insert(self.tick, id.clone());
        self.map.insert(id, (tile, self.tick));
        self.bytes += size;
        self.trim();
    }

    pub fn remove(&mut self, id: &TileId) {
        if let Some((tile, t)) = self.map.remove(id) {
            self.order.remove(&t);
            self.bytes -= tile.data.len();
        }
    }

    pub fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.bytes = 0;
    }

    pub fn bytes(&self) -> usize {
        self.bytes
    }

    fn trim(&mut self) {
        while self.bytes > self.limit {
            let Some((_, id)) = self.order.pop_first() else {
                break;
            };
            if let Some((tile, _)) = self.map.remove(&id) {
                self.bytes -= tile.data.len();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tile(n: usize) -> MemTile {
        MemTile {
            data: Arc::new(vec![0; n]),
            ctype: "image/png".into(),
            expires: 0,
        }
    }

    fn id(x: u32) -> TileId {
        TileId {
            layer: "a".into(),
            z: 1,
            x,
            y: 0,
        }
    }

    #[test]
    fn evicts_least_recent() {
        let mut m = MemCache::new(30);
        m.put(id(1), tile(10));
        m.put(id(2), tile(10));
        m.put(id(3), tile(10));
        assert!(m.get(&id(1)).is_some());
        m.put(id(4), tile(10));
        assert!(m.get(&id(2)).is_none());
        assert!(m.get(&id(1)).is_some());
        assert_eq!(m.bytes(), 30);
        m.set_limit(10);
        assert_eq!(m.bytes(), 10);
    }
}
