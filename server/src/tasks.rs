//! Background work: invite expiry and daily database backups (UYELIK §8.3).

use std::path::PathBuf;
use std::time::Duration;

use alp_protocol::wire::{InviteInfo, InviteStatus, Server};

use crate::conn::now_secs;
use crate::state::Shared;

pub const DAILY_KEEP: usize = 7;

/// Closes expired invites (refunding rights) periodically and tells online inviters.
pub async fn sweeper(st: Shared) {
    let mut t = tokio::time::interval(st.cfg.limits.sweep_interval);
    t.tick().await; // the first tick is immediate; the first sweep comes one interval later
    loop {
        t.tick().await;
        let _auth = st.auth_lock();
        let res = st.db().sweep(now_secs());
        match res {
            Ok(expired) => {
                for inv in expired {
                    if let Some(i) = inv.inviter {
                        let info = InviteInfo { id: inv.id, kind: inv.kind, expires: inv.expires, status: InviteStatus::Closed };
                        // The row is gone; the app deletes S.
                        st.send_to(&i, &Server::Invite(info));
                    }
                }
            }
            Err(e) => eprintln!("sweep: database error: {e}"),
        }
    }
}

/// Makes `daily-YYYYMMDD.db` once a day (checked hourly) and keeps the newest seven.
pub async fn daily_backup(st: Shared) {
    let mut t = tokio::time::interval(Duration::from_secs(3600));
    loop {
        t.tick().await;
        let name = format!("daily-{}.db", date_stamp(now_secs()));
        let path = backup_dir(&st).join(&name);
        if path.exists() {
            continue;
        }
        let st2 = st.clone();
        match tokio::task::spawn_blocking(move || backup_to(&st2, &name)).await {
            Ok(Ok(_)) => prune(&st),
            Ok(Err(e)) => eprintln!("daily backup failed: {e}"),
            Err(e) => eprintln!("daily backup task failed: {e}"),
        }
    }
}

pub fn backup_dir(st: &Shared) -> PathBuf {
    st.cfg.data_dir.join("backups")
}

/// Writes a consistent copy of the database to `backups/<name>`. Blocking: call from a
/// blocking thread. Uses its own connection, so it does not hold the server's database lock.
pub fn backup_to(st: &Shared, name: &str) -> Result<PathBuf, String> {
    let dir = backup_dir(st);
    std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let path = dir.join(name);
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = dir.join(format!("{name}.{}-{n}.tmp", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    crate::db::backup_file(&st.cfg.data_dir.join(crate::DB_FILE), &tmp).map_err(|e| format!("backup failed: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("cannot rename backup: {e}"))?;
    Ok(path)
}

fn prune(st: &Shared) {
    let Ok(rd) = std::fs::read_dir(backup_dir(st)) else { return };
    let mut daily: Vec<PathBuf> = rd
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("daily-") && n.ends_with(".db"))
        })
        .collect();
    daily.sort();
    while daily.len() > DAILY_KEEP {
        let old = daily.remove(0);
        if let Err(e) = std::fs::remove_file(&old) {
            eprintln!("cannot remove old backup {}: {e}", old.display());
        }
    }
}

/// `YYYYMMDD` (UTC) from Unix seconds (days-to-civil, Howard Hinnant).
pub fn date_stamp(secs: u64) -> String {
    let (y, m, d) = civil(secs / 86_400);
    format!("{y:04}{m:02}{d:02}")
}

/// `YYYYMMDD-HHMMSS` (UTC).
pub fn time_stamp(secs: u64) -> String {
    let s = secs % 86_400;
    format!("{}-{:02}{:02}{:02}", date_stamp(secs), s / 3600, s % 3600 / 60, s % 60)
}

fn civil(days: u64) -> (i64, u32, u32) {
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = yoe + era * 400 + i64::from(m <= 2);
    (y, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates() {
        assert_eq!(date_stamp(0), "19700101");
        assert_eq!(date_stamp(951_782_400), "20000229"); // leap day
        assert_eq!(date_stamp(1_798_675_200), "20261231");
        assert_eq!(time_stamp(1_798_675_200 + 3_661), "20261231-010101");
    }
}
