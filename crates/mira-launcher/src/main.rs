//! Mira.exe (owner 2026-12-07: 「只要打開一個 exe 他就會自動打開，這個執行檔關閉他就會自己關機」).
//! Opening it starts Mira the usual way (`manual-host.mjs --remote`: private-network page and local model when
//! configured as Main) and opens the page. Closing its window stops Mira and the model it started (`manual-host.mjs --stop`).
//! Closing a console window kills every process attached to it, so the stop runs in a small detached copy of this
//! program ("guard") that waits for the window's process to end. The stop is the normal graceful one: a turn in
//! progress is allowed to finish; the guard keeps asking until Mira reports it has stopped (hard ceiling 20 minutes).
use std::fs::OpenOptions;
use std::io::{self, BufRead, Read, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, ExitStatus, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FILETIME {
    low: u32,
    high: u32,
}

#[repr(C)]
struct ReasonContext {
    version: u32,
    flags: u32,
    simple_reason: *const u16,
    // The detailed-reason fields reserve space for the rest of the Win32 union.
    unused_id: u32,
    unused_count: u32,
    unused_strings: isize,
}

#[link(name = "kernel32")]
extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
    fn GetProcessTimes(
        handle: isize,
        creation: *mut FILETIME,
        exit: *mut FILETIME,
        kernel: *mut FILETIME,
        user: *mut FILETIME,
    ) -> i32;
    fn TerminateProcess(handle: isize, exit_code: u32) -> i32;
    fn WaitForSingleObject(handle: isize, millis: u32) -> u32;
    fn CloseHandle(handle: isize) -> i32;
    fn PowerCreateRequest(context: *const ReasonContext) -> isize;
    fn PowerSetRequest(handle: isize, request_type: i32) -> i32;
    fn PowerClearRequest(handle: isize, request_type: i32) -> i32;
    fn SetConsoleOutputCP(page: u32) -> i32;
    fn SetConsoleCP(page: u32) -> i32;
    fn SetConsoleTitleW(title: *const u16) -> i32;
    fn CreateMutexW(attributes: *const u8, initial: i32, name: *const u16) -> isize;
    fn GetLastError() -> u32;
}
const SYNCHRONIZE: u32 = 0x0010_0000;
const INFINITE: u32 = 0xFFFF_FFFF;
const ERROR_ALREADY_EXISTS: u32 = 183;
const DETACHED_PROCESS: u32 = 0x0000_0008;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const STOP_CEILING: Duration = Duration::from_secs(20 * 60);
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const PROCESS_TERMINATE: u32 = 0x0001;
const WAIT_OBJECT_0: u32 = 0;
const WAIT_TIMEOUT: u32 = 258;
const POWER_REQUEST_SYSTEM_REQUIRED: i32 = 1;
const FILE_FLAG_SEQUENTIAL_SCAN: u32 = 0x0800_0000;

fn wide(text: &str) -> Vec<u16> { text.encode_utf16().chain(Some(0)).collect() }

/// The Mira checkout this launcher runs: MIRA_ROOT, else the folder next to Mira.exe if it holds scripts/manual-host.mjs,
/// else the build checkout.
fn root() -> PathBuf {
    if let Some(dir) = std::env::var_os("MIRA_ROOT") { return PathBuf::from(dir); }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if dir.join("scripts").join("manual-host.mjs").exists() { return dir.to_path_buf(); }
        }
    }
    let crate_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    crate_dir.parent().and_then(|p| p.parent()).unwrap_or(crate_dir).to_path_buf()
}
fn node() -> Option<PathBuf> {
    let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_default();
    let pi = local.join("pi-node").join("current").join("node.exe");
    if pi.exists() { return Some(pi); }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join("node.exe");
            if candidate.exists() { return Some(candidate); }
        }
    }
    None
}
fn host(args: &[&str]) -> Command {
    let root = root();
    let mut command = Command::new(node().unwrap_or_else(|| PathBuf::from("node.exe")));
    command.arg("--experimental-strip-types").arg(root.join("scripts").join("manual-host.mjs"))
        .arg(root.join(".runtime").join("manual-host.json")).args(args)
        .current_dir(&root).env("NODE_NO_WARNINGS", "1");
    command
}
fn run(args: &[&str]) -> Option<ExitStatus> { host(args).status().ok() }
fn log(line: &str) {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(root().join(".runtime").join("launcher.log")) {
        let _ = writeln!(file, "[{secs}] {line}");
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let helper_result = match args.as_slice() {
        [_, command] if command == "--keep-awake" => Some(keep_awake()),
        [_, command, files @ ..] if command == "--prewarm" && !files.is_empty() => {
            Some(prewarm(files))
        }
        [_, command, pid] if command == "--proc-start-time" => Some(proc_start_time(pid)),
        [_, command, pid, started_at] if command == "--proc-stop" => Some(proc_stop(pid, started_at)),
        [_, command, ..] if matches!(command.as_str(), "--keep-awake" | "--prewarm" | "--proc-start-time" | "--proc-stop") => {
            Some(Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid launcher helper arguments")))
        }
        _ => None,
    };
    if let Some(result) = helper_result {
        if let Err(error) = result {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    if args.len() == 3 && args[1] == "--guard" {
        if let Ok(pid) = args[2].parse() { guard(pid); }
        return;
    }
    unsafe {
        SetConsoleOutputCP(65001);
        SetConsoleCP(65001);
        SetConsoleTitleW(wide("Mira（關閉這個視窗就會關閉 Mira）").as_ptr());
    }
    if node().is_none() {
        println!("找不到 Node.js（未找到 Pi 的 node.exe，PATH 中也找不到 node.exe）。\n請安裝 Node.js 22 以上或 Pi。按 Enter 結束。");
        let _ = std::io::stdin().lock().read_line(&mut String::new());
        return;
    }
    // One window owns Mira; opening the exe again only opens the page.
    let _owner = unsafe { CreateMutexW(std::ptr::null(), 0, wide("Local\\MiraLauncher").as_ptr()) };
    if _owner != 0 && unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        println!("Mira 已經由另一個視窗開著，幫你開啟網頁。");
        run(&["--open"]);
        sleep(Duration::from_secs(3));
        return;
    }
    start_guard();
    println!("正在啟動 Mira…（第一次載入本機模型要幾分鐘）\n");
    let started = run(&["--remote"]).map(|s| s.success()).unwrap_or(false);
    if started {
        println!("\nMira 已開啟。\n關閉這個視窗就會關閉 Mira（包含本機模型）。\n按 Enter 可以再開一次網頁。");
    } else {
        println!("\n啟動沒有完成，原因在上面。關閉這個視窗會停止已經開起來的部分。\n按 Enter 再試一次開啟網頁。");
    }
    let stdin = std::io::stdin();
    let mut line = String::new();
    loop {
        line.clear();
        match stdin.lock().read_line(&mut line) {
            Ok(0) | Err(_) => sleep(Duration::from_secs(3600)),
            Ok(_) => { run(&["--open"]); }
        }
    }
}

fn keep_awake() -> io::Result<()> {
    let reason = wide("Mira: owner-selected keep-awake mode");
    let context = ReasonContext {
        version: 0,
        flags: 1,
        simple_reason: reason.as_ptr(),
        unused_id: 0,
        unused_count: 0,
        unused_strings: 0,
    };
    let handle = unsafe { PowerCreateRequest(&context) };
    if handle == -1 {
        return Err(io::Error::last_os_error());
    }

    let mut active = false;
    let result = (|| {
        let mut stdin = io::stdin().lock();
        let mut stdout = io::stdout().lock();
        writeln!(stdout, "ready")?;
        stdout.flush()?;

        let mut line = String::new();
        while stdin.read_line(&mut line)? != 0 {
            let command = line.trim_end_matches(['\r', '\n']);
            let next = match command {
                "on" => true,
                "off" => false,
                _ => return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid-power-command")),
            };
            if next != active {
                let ok = unsafe {
                    if next {
                        PowerSetRequest(handle, POWER_REQUEST_SYSTEM_REQUIRED)
                    } else {
                        PowerClearRequest(handle, POWER_REQUEST_SYSTEM_REQUIRED)
                    }
                };
                if ok == 0 {
                    return Err(io::Error::last_os_error());
                }
                active = next;
            }
            writeln!(stdout, "{command}")?;
            stdout.flush()?;
            line.clear();
        }
        Ok(())
    })();
    unsafe {
        if active {
            PowerClearRequest(handle, POWER_REQUEST_SYSTEM_REQUIRED);
        }
        CloseHandle(handle);
    }
    result
}

fn prewarm(files: &[String]) -> io::Result<()> {
    let mut buffer = vec![0u8; 8 * 1024 * 1024];
    for path in files {
        let mut file = OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_SEQUENTIAL_SCAN)
            .open(path)?;
        while file.read(&mut buffer)? != 0 {}
    }
    Ok(())
}

fn process_creation_ticks(handle: isize) -> io::Result<u64> {
    let [mut creation, mut exit, mut kernel, mut user] = [FILETIME::default(); 4];
    if unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((u64::from(creation.high) << 32) | u64::from(creation.low))
}

fn proc_start_time(pid: &str) -> io::Result<()> {
    let pid = pid.parse::<u32>().map_err(io::Error::other)?;
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle == 0 {
        return Err(io::Error::last_os_error());
    }
    let ticks = process_creation_ticks(handle);
    unsafe { CloseHandle(handle) };
    writeln!(io::stdout(), "{}", filetime_to_iso8601(ticks?))
}

fn proc_stop(pid: &str, started_at: &str) -> io::Result<()> {
    let pid = pid.parse::<u32>().map_err(io::Error::other)?;
    let access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE;
    let handle = unsafe { OpenProcess(access, 0, pid) };
    if handle == 0 {
        return Ok(());
    }
    let result = if process_creation_ticks(handle).is_ok_and(|ticks| filetime_to_iso8601(ticks) == started_at) {
        // Query and terminate through the same handle so a reused PID cannot change the target.
        let wait = unsafe {
            TerminateProcess(handle, 1);
            WaitForSingleObject(handle, 5000)
        };
        match wait {
            WAIT_OBJECT_0 => Ok(()),
            WAIT_TIMEOUT => Err(io::Error::new(io::ErrorKind::TimedOut, "process did not exit")),
            _ => Err(io::Error::last_os_error()),
        }
    } else {
        Ok(())
    };
    unsafe { CloseHandle(handle) };
    result
}

fn filetime_to_iso8601(ticks: u64) -> String {
    const TICKS_PER_SECOND: u64 = 10_000_000;
    const SECONDS_PER_DAY: u64 = 86_400;
    const DAYS_FROM_FILETIME_TO_UNIX_EPOCH: i64 = 134_774;
    let seconds = ticks / TICKS_PER_SECOND;
    let fraction = ticks % TICKS_PER_SECOND;

    // Gregorian calendar conversion in 400-year cycles, counting from March of year zero.
    let days = (seconds / SECONDS_PER_DAY) as i64 - DAYS_FROM_FILETIME_TO_UNIX_EPOCH + 719_468;
    let era = days / 146_097;
    let day_of_era = days % 146_097;
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = era * 400 + year_of_era;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let march_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * march_month + 2) / 5 + 1;
    let month = if march_month < 10 { march_month + 3 } else { march_month - 9 };
    let year = year + i64::from(month <= 2);
    let hour = seconds % SECONDS_PER_DAY / 3600;
    let minute = seconds % 3600 / 60;
    let second = seconds % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{fraction:07}Z")
}

fn start_guard() {
    let Ok(exe) = std::env::current_exe() else { return };
    let pid = std::process::id().to_string();
    let spawn = |flags: u32| Command::new(&exe).args(["--guard", &pid]).creation_flags(flags)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
    // Break away from a terminal's job object so closing the tab does not take the guard with it; not every job allows it.
    if spawn(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB).is_err() {
        if let Err(error) = spawn(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP) {
            println!("注意：無法啟動關閉時的自動停止（{error}）。之後請用 Mira.cmd --stop 關閉。");
        }
    }
}

fn guard(pid: u32) {
    let handle = unsafe { OpenProcess(SYNCHRONIZE, 0, pid) };
    if handle != 0 {
        unsafe { WaitForSingleObject(handle, INFINITE); CloseHandle(handle); }
    }
    log("window closed; stopping Mira");
    let began = Instant::now();
    let mut wait = 5;
    loop {
        let output = host(&["--stop"]).creation_flags(CREATE_NO_WINDOW).stdin(Stdio::null()).output();
        let text = match output {
            Ok(out) => format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)),
            Err(error) => format!("could not run the stop: {error}"),
        };
        log(text.trim());
        // "stopping" means a turn is still finishing; ask again until the host reports stopped or offline.
        if text.contains("\"stopped\"") || text.contains("\"offline\"") { log("stopped"); return; }
        if began.elapsed() > STOP_CEILING { log("gave up after 20 minutes; Mira may still be running"); return; }
        sleep(Duration::from_secs(wait));
        wait = (wait * 2).min(60);
    }
}

#[cfg(test)]
mod tests {
    use super::filetime_to_iso8601;

    #[test]
    fn formats_filetime_with_seven_fractional_digits() {
        assert_eq!(
            filetime_to_iso8601(116_444_736_000_000_000),
            "1970-01-01T00:00:00.0000000Z"
        );
        assert_eq!(
            filetime_to_iso8601(133_537_247_999_999_999),
            "2024-02-29T23:59:59.9999999Z"
        );
        assert_eq!(
            filetime_to_iso8601(134_414_208_001_234_567),
            "2026-12-11T00:00:00.1234567Z"
        );
    }
}
