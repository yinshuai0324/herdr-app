use std::cell::Cell;
use std::time::{Duration, Instant};

const STALL_TIMEOUT: Duration = Duration::from_millis(500);

/// One outstanding timer per window, shared across a burst of frames.
#[derive(Default)]
pub(super) struct FrameWatch {
    deadline: Cell<Option<Instant>>,
}

#[derive(Debug, PartialEq)]
pub(super) enum WatchAction {
    Idle,
    Wait(Duration),
    Recover,
}

impl FrameWatch {
    /// A new frame gets its own grace period. Repeated requests for the same
    /// unserved frame must not keep postponing recovery.
    pub(super) fn request(&self, already_pending: bool, now: Instant) -> Option<Duration> {
        let armed = self.deadline.get().is_some();
        if !armed || !already_pending {
            self.deadline.set(Some(now + STALL_TIMEOUT));
        }
        (!armed).then_some(STALL_TIMEOUT)
    }

    pub(super) fn check(&self, pending: bool, now: Instant) -> WatchAction {
        let Some(deadline) = self.deadline.take() else {
            return WatchAction::Idle;
        };
        if !pending {
            return WatchAction::Idle;
        }
        if now < deadline {
            self.deadline.set(Some(deadline));
            return WatchAction::Wait(deadline - now);
        }
        WatchAction::Recover
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_wakes_do_not_postpone_recovery_or_queue_more_timers() {
        let watch = FrameWatch::default();
        let start = Instant::now();
        assert_eq!(watch.request(false, start), Some(STALL_TIMEOUT));
        assert_eq!(watch.request(true, start + STALL_TIMEOUT / 2), None);
        assert_eq!(
            watch.check(true, start + STALL_TIMEOUT),
            WatchAction::Recover
        );
        assert_eq!(watch.check(true, start + STALL_TIMEOUT), WatchAction::Idle);
        assert_eq!(
            watch.request(false, start + STALL_TIMEOUT),
            Some(STALL_TIMEOUT)
        );
    }

    #[test]
    fn a_new_frame_during_animation_gets_its_own_deadline() {
        let watch = FrameWatch::default();
        let start = Instant::now();
        watch.request(false, start);
        let next = start + STALL_TIMEOUT / 2;
        assert_eq!(watch.request(false, next), None);
        assert_eq!(
            watch.check(true, start + STALL_TIMEOUT),
            WatchAction::Wait(STALL_TIMEOUT / 2)
        );
        assert_eq!(
            watch.check(true, next + STALL_TIMEOUT),
            WatchAction::Recover
        );
    }

    #[test]
    fn served_or_hidden_windows_stop_checking_and_can_rearm_on_resume() {
        let watch = FrameWatch::default();
        let start = Instant::now();
        watch.request(false, start);
        assert_eq!(watch.check(false, start + STALL_TIMEOUT), WatchAction::Idle);
        let resume = start + STALL_TIMEOUT * 10;
        assert_eq!(watch.request(true, resume), Some(STALL_TIMEOUT));
        assert_eq!(
            watch.check(false, resume + STALL_TIMEOUT),
            WatchAction::Idle
        );
    }
}
