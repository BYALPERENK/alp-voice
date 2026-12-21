//! Rate limits and the pool of unauthenticated connections (UYELIK §8.1).

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::Instant;

/// Token bucket: `rate` tokens per second up to `burst`.
pub struct Bucket {
    rate: f64,
    burst: f64,
    tokens: f64,
    last: Instant,
}

impl Bucket {
    pub fn new((rate, burst): (f64, f64)) -> Self {
        Bucket { rate, burst, tokens: burst, last: Instant::now() }
    }

    pub fn take(&mut self) -> bool {
        let now = Instant::now();
        self.tokens = (self.tokens + now.duration_since(self.last).as_secs_f64() * self.rate).min(self.burst);
        self.last = now;
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

/// Per-IP key: IPv4 address, or the /64 prefix of an IPv6 address (one home network).
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum IpKey {
    V4([u8; 4]),
    V6([u8; 8]),
}

pub fn ip_key(ip: IpAddr) -> IpKey {
    match ip {
        IpAddr::V4(v4) => IpKey::V4(v4.octets()),
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpKey::V4(v4.octets()),
            None => {
                let o = v6.octets();
                IpKey::V6([o[0], o[1], o[2], o[3], o[4], o[5], o[6], o[7]])
            }
        },
    }
}

#[derive(Default)]
struct PoolInner {
    total: usize,
    per_ip: HashMap<IpKey, usize>,
}

/// Unauthenticated connections have their own pool, so filling it does not affect members
/// who are already logged in.
#[derive(Clone)]
pub struct UnauthPool {
    inner: Arc<Mutex<PoolInner>>,
    max_total: usize,
    max_per_ip: usize,
}

/// Held while a connection is unauthenticated; released on drop.
pub struct UnauthPermit {
    pool: UnauthPool,
    key: IpKey,
}

impl UnauthPool {
    pub fn new(max_total: usize, max_per_ip: usize) -> Self {
        UnauthPool { inner: Arc::default(), max_total, max_per_ip }
    }

    pub fn try_acquire(&self, ip: IpAddr) -> Option<UnauthPermit> {
        let key = ip_key(ip);
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let n = g.per_ip.get(&key).copied().unwrap_or(0);
        if g.total >= self.max_total || n >= self.max_per_ip {
            return None;
        }
        g.total += 1;
        g.per_ip.insert(key, n + 1);
        Some(UnauthPermit { pool: self.clone(), key })
    }

    pub fn in_use(&self) -> usize {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).total
    }
}

impl Drop for UnauthPermit {
    fn drop(&mut self) {
        let mut g = self.pool.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.total = g.total.saturating_sub(1);
        if let Some(n) = g.per_ip.get_mut(&self.key) {
            *n -= 1;
            if *n == 0 {
                g.per_ip.remove(&self.key);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pool_limits_and_release() {
        let pool = UnauthPool::new(3, 2);
        let a: IpAddr = "1.2.3.4".parse().unwrap();
        let b: IpAddr = "2001:db8:1:2:aaaa::1".parse().unwrap();
        let b2: IpAddr = "2001:db8:1:2:bbbb::9".parse().unwrap(); // same /64
        let p1 = pool.try_acquire(a).unwrap();
        let _p2 = pool.try_acquire(a).unwrap();
        assert!(pool.try_acquire(a).is_none()); // per IP
        let _p3 = pool.try_acquire(b).unwrap();
        assert!(pool.try_acquire(b2).is_none()); // total
        drop(p1);
        assert!(pool.try_acquire(b2).is_some()); // freed one; b's /64 has 1 → 2 allowed
        assert_eq!(ip_key("::ffff:1.2.3.4".parse().unwrap()), ip_key(a));
    }

    #[test]
    fn bucket() {
        let mut b = Bucket::new((1.0, 3.0));
        assert!(b.take() && b.take() && b.take());
        assert!(!b.take());
    }
}
