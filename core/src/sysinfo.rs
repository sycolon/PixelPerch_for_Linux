//! The System tab: load numbers from /proc and /sys, and the apps using them.
//!
//! Everything is read when asked (the island asks once a second while the tab is
//! open) and rates are worked out against the last time it was asked, so nothing
//! runs in between. An "app" is what systemd calls one: the `app-*.scope` (or
//! snap scope) a desktop launcher put the processes in. Processes outside such a
//! scope (the shell, the session, this daemon) are never listed, so they are
//! also never offered to be closed.

use std::collections::HashMap;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Clock ticks per second as /proc counts CPU time (100 on every Linux in use).
const TICKS: f64 = 100.0;
const PAGE: u64 = 4096;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Stats {
    pub cpu: f64,
    pub ram: f64,
    pub ram_used: u64,
    pub ram_total: u64,
    /// (busy percent, temperature in °C when known)
    pub gpu: Option<(f64, Option<f64>)>,
    pub disk_bps: f64,
    pub net_bps: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct AppUse {
    pub key: String,
    /// Percent of the whole machine.
    pub cpu: f64,
    /// Bytes not shared with other processes.
    pub mem: u64,
    pub procs: u32,
}

// ---- parsing (kept apart from reading so that it can be tested) ----------------

/// (all ticks, idle ticks) from the "cpu" line of /proc/stat.
pub fn parse_cpu(stat: &str) -> Option<(u64, u64)> {
    let line = stat.lines().find(|l| l.starts_with("cpu "))?;
    let v: Vec<u64> = line.split_whitespace().skip(1).filter_map(|n| n.parse().ok()).collect();
    if v.len() < 5 {
        return None;
    }
    let total: u64 = v.iter().take(8).sum();
    Some((total, v[3] + v[4]))
}

/// (total, available) bytes from /proc/meminfo.
pub fn parse_meminfo(text: &str) -> Option<(u64, u64)> {
    let kb = |name: &str| -> Option<u64> {
        let line = text.lines().find(|l| l.starts_with(name))?;
        line.split_whitespace().nth(1)?.parse::<u64>().ok().map(|k| k * 1024)
    };
    Some((kb("MemTotal:")?, kb("MemAvailable:")?))
}

fn whole_disk(name: &str) -> bool {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if let Some(rest) = name.strip_prefix("nvme") {
        // nvme0n1 is a disk, nvme0n1p2 a partition of it
        return rest.split_once('n').is_some_and(|(a, b)| digits(a) && digits(b));
    }
    if let Some(rest) = name.strip_prefix("mmcblk") {
        return digits(rest);
    }
    for prefix in ["sd", "vd", "xvd", "hd"] {
        if let Some(rest) = name.strip_prefix(prefix) {
            return !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_lowercase());
        }
    }
    false
}

/// Bytes read and written so far by the whole disks, from /proc/diskstats.
pub fn parse_disk_bytes(text: &str) -> u64 {
    text.lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            if f.len() < 10 || !whole_disk(f[2]) {
                return None;
            }
            Some((f[5].parse::<u64>().ok()? + f[9].parse::<u64>().ok()?) * 512)
        })
        .sum()
}

/// Bytes received and sent so far by real interfaces, from /proc/net/dev.
pub fn parse_net_bytes(text: &str) -> u64 {
    text.lines()
        .skip(2)
        .filter_map(|l| {
            let (name, rest) = l.split_once(':')?;
            let name = name.trim();
            if name == "lo" || name.starts_with("veth") || name.starts_with("docker") || name.starts_with("br-") {
                return None;
            }
            let f: Vec<&str> = rest.split_whitespace().collect();
            Some(f.first()?.parse::<u64>().ok()? + f.get(8)?.parse::<u64>().ok()?)
        })
        .sum()
}

/// utime + stime (ticks) from /proc/<pid>/stat; the name in it may hold spaces and ')'.
pub fn parse_ticks(stat: &str) -> Option<u64> {
    let after = &stat[stat.rfind(')')? + 1..];
    let f: Vec<&str> = after.split_whitespace().collect();
    Some(f.get(11)?.parse::<u64>().ok()? + f.get(12)?.parse::<u64>().ok()?)
}

/// Resident pages not shared with others (resident - shared), in bytes, from /proc/<pid>/statm.
pub fn parse_private(statm: &str) -> Option<u64> {
    let f: Vec<u64> = statm.split_whitespace().filter_map(|n| n.parse().ok()).collect();
    Some(f.get(1)?.saturating_sub(*f.get(2)?) * PAGE)
}

/// systemd escapes some characters in unit names as \xNN.
fn unescape(unit: &str) -> String {
    unit.replace("\\x2d", "-").replace("\\x40", "@").replace("\\x2e", ".").replace("\\x5f", "_")
}

fn unit_app(unit: &str) -> Option<String> {
    let unit = unescape(unit);
    if let Some(inner) = unit.strip_prefix("snap.").and_then(|u| u.strip_suffix(".scope")) {
        // snap.brave.brave-<uuid>.scope
        let b = inner.as_bytes();
        let name = if inner.len() > 37 && b[inner.len() - 37] == b'-' { &inner[..inner.len() - 37] } else { inner };
        return Some(format!("snap.{name}"));
    }
    let rest = unit.strip_prefix("app-")?;
    let rest = [".scope", ".service", ".slice"].iter().find_map(|s| rest.strip_suffix(s)).unwrap_or(rest);
    let rest = rest.split('@').next().unwrap_or(rest);
    // app-<launcher>-<id>-<random number>
    let rest = match rest.rsplit_once('-') {
        Some((head, tail)) if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) => head,
        _ => rest,
    };
    let id = ["gnome-", "flatpak-", "kde-", "xfce-", "snap-"].iter().find_map(|p| rest.strip_prefix(p)).unwrap_or(rest);
    if id.is_empty() { None } else { Some(id.to_string()) }
}

/// The app a /proc/<pid>/cgroup file puts a process in, if it is in one.
pub fn cgroup_app(cgroup: &str) -> Option<String> {
    for line in cgroup.lines() {
        let path = line.splitn(3, ':').nth(2)?;
        for part in path.split('/') {
            if part == "app.slice" {
                continue;
            }
            if part.starts_with("app-") || part.starts_with("snap.") {
                return unit_app(part);
            }
        }
    }
    None
}

// ---- reading ---------------------------------------------------------------------

fn read(path: &str) -> String {
    fs::read_to_string(path).unwrap_or_default()
}

/// The GPU's busy percent and temperature: AMD through sysfs, NVIDIA through nvidia-smi.
fn read_gpu(nvidia_missing: &mut bool) -> Option<(f64, Option<f64>)> {
    if let Ok(cards) = fs::read_dir("/sys/class/drm") {
        for card in cards.flatten() {
            let dir = card.path().join("device");
            if let Ok(busy) = fs::read_to_string(dir.join("gpu_busy_percent")) {
                let busy: f64 = busy.trim().parse().ok()?;
                let temp = fs::read_dir(dir.join("hwmon")).ok().and_then(|h| {
                    h.flatten().find_map(|e| fs::read_to_string(e.path().join("temp1_input")).ok()?.trim().parse::<f64>().ok())
                });
                return Some((busy, temp.map(|t| t / 1000.0)));
            }
        }
    }
    if *nvidia_missing {
        return None;
    }
    let out = Command::new("nvidia-smi").args(["--query-gpu=utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits"]).output();
    match out {
        Ok(o) if o.status.success() => {
            let text = String::from_utf8_lossy(&o.stdout).into_owned();
            let line = text.lines().next()?;
            let mut it = line.split(',').map(|s| s.trim().parse::<f64>().ok());
            Some((it.next()??, it.next().flatten()))
        }
        _ => {
            *nvidia_missing = true;
            None
        }
    }
}

/// What the last look at the GPU found. Looking can mean running `nvidia-smi`,
/// which takes seconds when the card is asleep, so it happens on a thread of its
/// own and the answers to the island never wait for it.
#[derive(Default)]
struct GpuCache {
    value: Option<(f64, Option<f64>)>,
    at: Option<Instant>,
    looking: bool,
    nvidia_missing: bool,
}

pub struct Sampler {
    cpu_prev: Option<(u64, u64)>,
    io_prev: Option<(Instant, u64, u64)>,
    procs_prev: HashMap<u32, u64>,
    procs_time: Option<Instant>,
    gpu: Arc<Mutex<GpuCache>>,
    cores: f64,
    uid: u32,
}

impl Default for Sampler {
    fn default() -> Self {
        Sampler {
            cpu_prev: None,
            io_prev: None,
            procs_prev: HashMap::new(),
            procs_time: None,
            gpu: Arc::new(Mutex::new(GpuCache::default())),
            cores: std::thread::available_parallelism().map_or(1, |n| n.get()) as f64,
            uid: fs::metadata("/proc/self").map_or(0, |m| m.uid()),
        }
    }
}

impl Sampler {
    /// The numbers of the machine now; the rates are since the last call (0 on the first).
    pub fn stats(&mut self) -> Stats {
        let mut s = Stats::default();
        if let Some((total, idle)) = parse_cpu(&read("/proc/stat")) {
            if let Some((t0, i0)) = self.cpu_prev {
                let dt = total.saturating_sub(t0) as f64;
                if dt > 0.0 {
                    s.cpu = (100.0 * (1.0 - idle.saturating_sub(i0) as f64 / dt)).clamp(0.0, 100.0);
                }
            }
            self.cpu_prev = Some((total, idle));
        }
        if let Some((total, available)) = parse_meminfo(&read("/proc/meminfo")) {
            s.ram_total = total;
            s.ram_used = total.saturating_sub(available);
            s.ram = if total > 0 { 100.0 * s.ram_used as f64 / total as f64 } else { 0.0 };
        }
        let (disk, net) = (parse_disk_bytes(&read("/proc/diskstats")), parse_net_bytes(&read("/proc/net/dev")));
        let now = Instant::now();
        if let Some((t0, d0, n0)) = self.io_prev {
            let secs = now.duration_since(t0).as_secs_f64().max(0.001);
            s.disk_bps = disk.saturating_sub(d0) as f64 / secs;
            s.net_bps = net.saturating_sub(n0) as f64 / secs;
        }
        self.io_prev = Some((now, disk, net));
        // The GPU is looked at in the background, at most every two seconds; the
        // first answers have no GPU yet.
        let start = {
            let mut g = self.gpu.lock().unwrap_or_else(|e| e.into_inner());
            let stale = g.at.is_none_or(|t| now.duration_since(t) > Duration::from_secs(2));
            let start = stale && !g.looking;
            if start {
                g.looking = true;
            }
            s.gpu = g.value;
            start
        };
        if start {
            let cache = self.gpu.clone();
            std::thread::spawn(move || {
                let mut missing = cache.lock().unwrap_or_else(|e| e.into_inner()).nvidia_missing;
                let value = read_gpu(&mut missing);
                let mut g = cache.lock().unwrap_or_else(|e| e.into_inner());
                g.value = value;
                g.nvidia_missing = missing;
                g.at = Some(Instant::now());
                g.looking = false;
            });
        }
        s
    }

    fn own_processes(&self) -> Vec<(u32, String)> {
        let mut out = Vec::new();
        let Ok(dir) = fs::read_dir("/proc") else { return out };
        for entry in dir.flatten() {
            let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) else { continue };
            if entry.metadata().map_or(true, |m| m.uid() != self.uid) {
                continue;
            }
            if let Some(app) = cgroup_app(&read(&format!("/proc/{pid}/cgroup"))) {
                out.push((pid, app));
            }
        }
        out
    }

    /// What each app uses now, all of them, unsorted. CPU is since the last call.
    pub fn apps(&mut self) -> Vec<AppUse> {
        let now = Instant::now();
        let secs = self.procs_time.map(|t| now.duration_since(t).as_secs_f64());
        let mut by_app: HashMap<String, AppUse> = HashMap::new();
        let mut seen = HashMap::new();
        for (pid, app) in self.own_processes() {
            let Some(ticks) = parse_ticks(&read(&format!("/proc/{pid}/stat"))) else { continue };
            let mem = parse_private(&read(&format!("/proc/{pid}/statm"))).unwrap_or(0);
            let cpu = match (secs, self.procs_prev.get(&pid)) {
                (Some(secs), Some(before)) if secs > 0.0 => ticks.saturating_sub(*before) as f64 / TICKS / secs / self.cores * 100.0,
                _ => 0.0,
            };
            seen.insert(pid, ticks);
            let e = by_app.entry(app.clone()).or_insert(AppUse { key: app, cpu: 0.0, mem: 0, procs: 0 });
            e.cpu += cpu;
            e.mem += mem;
            e.procs += 1;
        }
        self.procs_prev = seen;
        self.procs_time = Some(now);
        by_app.into_values().collect()
    }

    /// Asks every process of the app to end (SIGTERM). Returns how many were asked.
    /// Only the user's own processes inside an app scope can be named by `key`.
    pub fn close_app(&self, key: &str) -> usize {
        let pids: Vec<String> = self.own_processes().into_iter().filter(|(_, a)| a == key).map(|(p, _)| p.to_string()).collect();
        if pids.is_empty() {
            return 0;
        }
        match Command::new("kill").arg("-TERM").args(&pids).status() {
            Ok(_) => pids.len(),
            Err(_) => 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_and_memory_lines() {
        assert_eq!(parse_cpu("cpu  100 10 50 800 40 5 5 0 0 0\ncpu0 1 1 1 1 1 1 1 1 0 0\n"), Some((1010, 840)));
        assert_eq!(parse_cpu("intr 1 2 3"), None);
        let mem = "MemTotal:       16000000 kB\nMemFree:  100 kB\nMemAvailable:    4000000 kB\n";
        assert_eq!(parse_meminfo(mem), Some((16_000_000 * 1024, 4_000_000 * 1024)));
    }

    #[test]
    fn only_whole_disks_count() {
        for (n, whole) in [("sda", true), ("sda1", false), ("nvme0n1", true), ("nvme0n1p2", false), ("mmcblk0", true), ("mmcblk0p1", false), ("loop0", false), ("dm-0", false), ("vdb", true)] {
            assert_eq!(whole_disk(n), whole, "{n}");
        }
        let text = "   8       0 sda 10 0 2000 5 20 0 4000 9 0 0 0\n   8       1 sda1 10 0 1999 5 20 0 3999 9 0 0 0\n   7       0 loop0 1 0 8 0 0 0 0 0 0 0 0\n";
        assert_eq!(parse_disk_bytes(text), (2000 + 4000) * 512);
    }

    #[test]
    fn network_bytes_skip_loopback_and_virtual_interfaces() {
        let text = "Inter-|   Receive\n face |bytes\n    lo: 500 1 0 0 0 0 0 0 500 1 0 0 0 0 0 0\n wlp2s0: 1000 5 0 0 0 0 0 0 300 4 0 0 0 0 0 0\ndocker0: 9 1 0 0 0 0 0 0 9 1 0 0 0 0 0 0\n";
        assert_eq!(parse_net_bytes(text), 1300);
    }

    #[test]
    fn process_numbers_survive_odd_names() {
        let stat = "123 (my (odd) app) S 1 123 123 0 -1 4194304 100 0 0 0 250 50 0 0 20 0 1 0 1000 1 1 18446744073709551615";
        assert_eq!(parse_ticks(stat), Some(300));
        assert_eq!(parse_private("5000 1200 200 10 0 900 0"), Some(1000 * 4096));
    }

    #[test]
    fn apps_are_found_from_the_cgroup() {
        let cg = |p: &str| format!("0::/user.slice/user-1000.slice/user@1000.service/app.slice/{p}\n");
        assert_eq!(cgroup_app(&cg("app-gnome-org.gnome.Nautilus-4242.scope")).as_deref(), Some("org.gnome.Nautilus"));
        assert_eq!(cgroup_app(&cg("app-flatpak-org.mozilla.firefox-777.scope")).as_deref(), Some("org.mozilla.firefox"));
        assert_eq!(cgroup_app(&cg("app-gnome-code\\x2durl\\x2dhandler-12.scope")).as_deref(), Some("code-url-handler"));
        assert_eq!(cgroup_app(&cg("snap.brave.brave-85fd4a68-7efd-4d82-ab29-3e77e99ffe66.scope")).as_deref(), Some("snap.brave.brave"));
        assert_eq!(cgroup_app(&cg("app-org.gnome.Terminal.slice/vte-spawn-1.scope")).as_deref(), Some("org.gnome.Terminal"));
        // the shell, the session and D-Bus-started services are not apps
        assert_eq!(cgroup_app("0::/user.slice/user-1000.slice/user@1000.service/session.slice/org.gnome.Shell@wayland.service\n"), None);
        assert_eq!(cgroup_app(&cg("dbus-:1.2-org.pixelperch.Core@0.service")), None);
        assert_eq!(cgroup_app("0::/system.slice/cron.service\n"), None);
    }

    #[test]
    fn a_live_sample_of_this_machine_makes_sense() {
        let mut s = Sampler::default();
        let first = s.stats();
        assert!(first.ram_total > 0 && first.ram > 0.0 && first.ram <= 100.0);
        std::thread::sleep(Duration::from_millis(60));
        let second = s.stats();
        assert!((0.0..=100.0).contains(&second.cpu));
        s.apps();
    }
}
