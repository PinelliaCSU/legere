//! Optional release-only load generator for the worker benchmark. Pin just
//! two short-lived test threads to one logical CPU. Other cores and the
//! foreground caller retain their normal affinity and scheduling policy.
use std::{
    hint::black_box,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentThread, GetProcessAffinityMask, GetThreadPriority,
    SetThreadAffinityMask, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL, THREAD_PRIORITY_NORMAL,
};

pub(super) struct Rival {
    stop: mpsc::Sender<()>,
    task: Option<thread::JoinHandle<()>>,
}

impl Drop for Rival {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(task) = self.task.take() {
            let _ = task.join();
        }
    }
}

fn pin(mask: usize) {
    // SAFETY: mask was selected from allowed process CPUs. Both test threads
    // exit after processing a single input file.
    assert_ne!(
        unsafe { SetThreadAffinityMask(GetCurrentThread(), mask) },
        0
    );
}

pub(super) fn start() -> Option<Rival> {
    let case = std::env::var("LEGERE_TEST_WRITER").unwrap_or_default();
    if case.is_empty() {
        super::set_background_priority();
        return None;
    }
    let mut available = 0;
    let mut system = 0;
    // SAFETY: both output pointers are valid. The current process handle is borrowed.
    unsafe { GetProcessAffinityMask(GetCurrentProcess(), &mut available, &mut system) }.unwrap();
    assert!(
        available.count_ones() >= 2,
        "requires at least two available CPUs"
    );
    let mask = 1usize << (usize::BITS - available.leading_zeros() - 1);
    pin(mask);
    let (stop, wait) = mpsc::channel();
    let (start, ready) = mpsc::channel();
    let task = thread::spawn(move || {
        pin(mask);
        // SAFETY: this call only observes the competitor thread's own priority.
        assert_eq!(
            unsafe { GetThreadPriority(GetCurrentThread()) },
            THREAD_PRIORITY_NORMAL.0
        );
        start.send(()).unwrap();
        let mut x = 0x243f6a8885a308d3u64;
        loop {
            let begin = Instant::now();
            while begin.elapsed() < Duration::from_millis(32) {
                for _ in 0..512 {
                    x = x.wrapping_mul(6364136223846793005).wrapping_add(1);
                }
                black_box(x);
            }
            if !matches!(
                wait.recv_timeout(Duration::from_millis(12)),
                Err(mpsc::RecvTimeoutError::Timeout)
            ) {
                break;
            }
        }
    });
    let rival = Rival {
        stop,
        task: Some(task),
    };
    ready.recv_timeout(Duration::from_secs(5)).unwrap();
    let expected = match case.as_str() {
        "A" => {
            // Baseline. Exactly the former worker priority, with no write guard.
            // SAFETY: only the dedicated test thread is changed.
            unsafe { SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL) }.unwrap();
            THREAD_PRIORITY_BELOW_NORMAL
        }
        "B" => {
            super::set_background_priority();
            THREAD_PRIORITY_NORMAL
        }
        _ => panic!("invalid LEGERE_TEST_WRITER variant"),
    };
    let mut first = true;
    super::gates::install(move |stage| {
        if first && stage == "batch" {
            // SAFETY: the probe runs on the dedicated worker inside the first write.
            assert_eq!(unsafe { GetThreadPriority(GetCurrentThread()) }, expected.0);
            first = false;
        }
    });
    Some(rival)
}
