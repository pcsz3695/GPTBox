use std::io::{self, Read};
use std::process::{Command, Output, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

/// 技术详情留在日志里，界面只展示发生了什么以及下一步。
pub fn user_error(message: &str, detail: impl std::fmt::Display) -> String {
    eprintln!("GPTBox: {message} ({detail})");
    message.to_owned()
}

/// 系统探测也遵守调用方的截止时间，避免一次卡住的命令拖过重启等待期限。
pub fn output_before(command: &mut Command, deadline: Instant) -> io::Result<Output> {
    let timed_out = || io::Error::new(io::ErrorKind::TimedOut, "system probe timed out");
    if Instant::now() >= deadline {
        return Err(timed_out());
    }
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");
    let (tx, rx) = mpsc::channel();
    for (is_stdout, pipe) in [
        (true, Box::new(stdout) as Box<dyn Read + Send>),
        (false, Box::new(stderr) as Box<dyn Read + Send>),
    ] {
        let tx = tx.clone();
        thread::spawn(move || {
            let mut bytes = Vec::new();
            let result = pipe.take(1_048_577).read_to_end(&mut bytes).and_then(|n| {
                if n > 1_048_576 {
                    Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "system probe output too large",
                    ))
                } else {
                    Ok(bytes)
                }
            });
            let _ = tx.send((is_stdout, result));
        });
    }
    drop(tx);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                thread::sleep(
                    Duration::from_millis(10)
                        .min(deadline.saturating_duration_since(Instant::now())),
                );
            }
            result => {
                let _ = child.kill(); // 只结束 GPTBox 自己启动的探测命令。
                let _ = child.wait();
                return Err(result.err().unwrap_or_else(timed_out));
            }
        }
    };
    let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
    for _ in 0..2 {
        let (is_stdout, bytes) = rx
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|_| timed_out())?;
        if is_stdout {
            stdout = bytes?;
        } else {
            stderr = bytes?;
        }
    }
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn system_probe_captures_output_and_enforces_its_deadline() {
        let out = output_before(
            Command::new("/bin/echo").arg("ready"),
            Instant::now() + Duration::from_secs(1),
        )
        .unwrap();
        assert!(out.status.success());
        assert_eq!(out.stdout, b"ready\n");
        let start = Instant::now();
        let error = output_before(
            Command::new("/bin/sleep").arg("5"),
            start + Duration::from_millis(30),
        )
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(start.elapsed() < Duration::from_secs(1));
    }
}

/// Prefer current settings while accepting overrides from older installations.
pub fn app_var(key: &str) -> Result<String, std::env::VarError> {
    match std::env::var(format!("GPTBOX_{key}")) {
        Err(std::env::VarError::NotPresent) => std::env::var(format!("OMNIBOX_{key}")),
        value => value,
    }
}

pub fn app_var_os(key: &str) -> Option<std::ffi::OsString> {
    std::env::var_os(format!("GPTBOX_{key}"))
        .or_else(|| std::env::var_os(format!("OMNIBOX_{key}")))
}
