//! Offline only. Never opens the app, a watcher, or the default library.
use std::{path::PathBuf, process::ExitCode};

fn main() -> ExitCode {
    let args = std::env::args_os()
        .skip(1)
        .map(PathBuf::from)
        .collect::<Vec<_>>();
    let [backup, current, out] = args.as_slice() else {
        eprintln!("restore_v12 <original.v1.bak> <upgraded-legere.db> <new-directory>");
        return ExitCode::from(2);
    };
    match legere_lib::db::restore::prepare_v12(backup, current, out) {
        Ok(report) => {
            println!("{}", serde_json::to_string_pretty(&report).unwrap());
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("{} {}", e.message, e.detail.as_deref().unwrap_or_default());
            ExitCode::FAILURE
        }
    }
}
