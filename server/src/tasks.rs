//! Background work: invite expiry and daily database backups (UYELIK §8.3).

use std::path::{Path, PathBuf};
use std::time::Duration;

use alp_protocol::wire::{InviteInfo, InviteStatus, Server};

use crate::conn::now_secs;
use crate::state::Shared;

pub const DAILY_KEEP: usize = 7;
/// Backups made by hand or before a restore are removed after this many days.
pub const MANUAL_KEEP_DAYS: u64 = 7;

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

/// Makes `daily-YYYYMMDD.db` once a day (checked hourly) and keeps the newest seven. Other
/// backups older than [`MANUAL_KEEP_DAYS`] are removed at the same time.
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
            Ok(Ok(_)) => prune(&backup_dir(&st), now_secs()),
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

/// Runs only after a new daily backup, so at least that one is always there.
fn prune(dir: &Path, now: u64) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let names: Vec<String> = rd.filter_map(|e| e.ok()?.file_name().into_string().ok()).collect();
    for old in outdated(names, now) {
        if let Err(e) = std::fs::remove_file(dir.join(&old)) {
            eprintln!("cannot remove old backup {old}: {e}");
        }
    }
}

/// Which backup files to remove; only names exactly as this program writes them.
fn outdated(names: Vec<String>, now: u64) -> Vec<String> {
    let oldest = date_stamp(now.saturating_sub(MANUAL_KEEP_DAYS * 86_400));
    let (mut daily, mut old) = (vec![], vec![]);
    for n in names {
        let Some(stem) = n.strip_suffix(".db") else { continue };
        if let Some(d) = stem.strip_prefix("daily-") {
            if is_stamp(d, "dddddddd") {
                daily.push(n);
            }
        } else if let Some(d) = stem.strip_prefix(BEFORE_RESTORE) {
            if is_stamp(d, "dddddddd-dddddd") && d[..8] < *oldest {
                old.push(n);
            }
        } else if let Some((d, seq)) = stem.strip_prefix("manual-").and_then(|r| r.rsplit_once('-'))
            && is_stamp(d, "dddddddd-dddddd")
            && !seq.is_empty()
            && seq.bytes().all(|b| b.is_ascii_digit())
            && d[..8] < *oldest
        {
            old.push(n);
        }
    }
    daily.sort();
    daily.truncate(daily.len().saturating_sub(DAILY_KEEP));
    old.extend(daily);
    old
}

/// `d` in the pattern stands for a digit, anything else for itself.
fn is_stamp(s: &str, pattern: &str) -> bool {
    s.len() == pattern.len() && s.bytes().zip(pattern.bytes()).all(|(c, p)| if p == b'd' { c.is_ascii_digit() } else { c == p })
}

const BEFORE_RESTORE: &str = "before-restore-";

/// Replaces the database with a backup; refused while a server uses the data directory.
/// `source` is copied into the data directory and checked there first. The current database is
/// saved to `backups/` and made complete without its WAL before anything of it is touched, so an
/// error or a crash at any point leaves either the current or the restored database.
/// Returns what to tell the operator.
pub fn restore(data_dir: &Path, source: &mut dyn std::io::Read, now: u64) -> Result<String, String> {
    let _lock = crate::lock_data_dir(data_dir)?;
    let tmp = data_dir.join("restore.tmp");
    let res = restore_locked(data_dir, &tmp, source, now);
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res
}

fn restore_locked(data_dir: &Path, tmp: &Path, source: &mut dyn std::io::Read, now: u64) -> Result<String, String> {
    let db = data_dir.join(crate::DB_FILE);
    let side = |ext: &str| data_dir.join(format!("{}{ext}", crate::DB_FILE));
    {
        let mut f = std::fs::File::create(tmp).map_err(|e| format!("cannot write to {}: {e}", data_dir.display()))?;
        std::io::copy(source, &mut f).and_then(|_| f.sync_all()).map_err(|e| format!("cannot copy the backup: {e}"))?;
    }
    let members = crate::db::check_backup(tmp).map_err(|e| format!("this is not a usable backup, nothing was changed: {e}"))?;

    let there = |p: &Path| p.try_exists().map_err(|e| format!("cannot read {}: {e}", p.display()));
    let mut saved = String::new();
    if there(&db)? || there(&side("-wal"))? {
        let dir = data_dir.join("backups");
        std::fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
        sync_dir(data_dir)?;
        let name = format!("{BEFORE_RESTORE}{}.db", time_stamp(now));
        let copy = dir.join(&name);
        if there(&copy)? {
            return Err("a restore was done in this same second; try again".into());
        }
        let damage = if !there(&db)? {
            Some("its main file is missing".to_owned())
        } else {
            match crate::db::backup_file(&db, &copy).and_then(|_| crate::db::checkpoint(&db)) {
                Ok(()) => None,
                Err(e) => {
                    let _ = std::fs::remove_file(&copy);
                    if !crate::db::is_damaged(&e) {
                        return Err(format!("cannot save the current database, nothing was changed: {e}"));
                    }
                    Some(e.to_string())
                }
            }
        };
        if let Some(why) = damage {
            // Keep its files exactly as they are. Never removed automatically, they may be all
            // that is left of the data.
            let raw = dir.join(format!("damaged-{}", time_stamp(now)));
            std::fs::create_dir(&raw).map_err(|e| format!("cannot create {}: {e}", raw.display()))?;
            for p in [db.clone(), side("-wal")] {
                if there(&p)? {
                    let to = raw.join(p.file_name().unwrap_or_default());
                    std::fs::copy(&p, &to).map_err(|e| format!("cannot save the current database, nothing was changed: {e}"))?;
                    sync(&to)?;
                }
            }
            sync_dir(&raw)?;
            saved = format!(
                "\nThe previous database is damaged ({why}). Its files were kept in {}; they are not removed automatically.",
                raw.display()
            );
        } else {
            sync(&copy)?;
            saved = format!("\nThe previous database was saved as {name}.");
        }
        sync_dir(&dir)?;
    }
    // Empty after the checkpoint (or saved above). It must never be applied to the new file.
    for ext in ["-wal", "-shm"] {
        match std::fs::remove_file(side(ext)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(format!("cannot remove {}: {e}{saved}", side(ext).display())),
            _ => {}
        }
    }
    sync_dir(data_dir)?;
    std::fs::rename(tmp, &db).map_err(|e| format!("cannot put the backup in place: {e}{saved}"))?;
    sync_dir(data_dir).map_err(|e| format!("the backup is in place, but the disk may not have stored it safely: {e}{saved}"))?;
    Ok(format!("Restored a database with {members} member(s). Start the server again.{saved}"))
}

fn sync(p: &Path) -> Result<(), String> {
    std::fs::File::options().write(true).open(p).and_then(|f| f.sync_all()).map_err(|e| format!("cannot write {}: {e}", p.display()))
}

/// Makes renames and new files in a directory survive a power cut.
#[cfg(unix)]
fn sync_dir(p: &Path) -> Result<(), String> {
    std::fs::File::open(p).and_then(|f| f.sync_all()).map_err(|e| format!("cannot write {}: {e}", p.display()))
}

/// Directories cannot be opened this way on Windows (development only).
#[cfg(not(unix))]
fn sync_dir(_p: &Path) -> Result<(), String> {
    Ok(())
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

    #[test]
    fn old_backups_are_selected() {
        let now = 1_798_675_200; // 2026-12-31
        let mut names: Vec<String> = (20..=31).map(|d| format!("daily-202612{d}.db")).collect();
        for n in [
            "manual-20261223-235959-0.db",
            "manual-20261224-000000-0.db",
            "before-restore-20261201-101010.db",
            "before-restore-20261230-101010.db",
            "manual-notes.db",
            "mine.db",
            "daily-20261201.txt",
            "daily-0-important.db",
            "daily-20200101-mine.db",
            "manual-20200101-keep.db",
            "before-restore-20200101-custom.db",
        ] {
            names.push(n.into());
        }
        let mut got = outdated(names, now);
        got.sort();
        let mut want: Vec<String> = (20..=24).map(|d| format!("daily-202612{d}.db")).collect();
        want.extend(["before-restore-20261201-101010.db".into(), "manual-20261223-235959-0.db".into()]);
        want.sort();
        assert_eq!(got, want);
        assert!(outdated(vec!["daily-20200101.db".into()], now).is_empty());
    }
}
