//! One status poller per signed-in app, owned by the windows that display it.
use crate::company_account::{ProxyReconnect, SignedInUser};
use gpui::*;
use serde_json::{Value, json};
use std::{net::IpAddr, time::Duration};

struct Shared(WeakEntity<Monitor>);
impl Global for Shared {}

pub(super) struct Monitor {
    pub(super) status: Value,
    _poll: Task<()>,
}

fn reconnect_status(cx: &App) -> Value {
    let state = cx.global::<ProxyReconnect>();
    if state.running {
        json!({ "connected": false, "reconnecting": true, "label": "正在重连代理…" })
    } else if let Some(error) = &state.error {
        json!({ "connected": false, "label": "代理重连失败", "error": error })
    } else if state.revision == 0 {
        json!({ "connected": false, "label": "正在检测代理…" })
    } else if let Some(ip) = cx.global::<SignedInUser>().expected_ip {
        json!({ "connected": true, "label": format!("虚拟环境当前 IP：{ip}") })
    } else {
        json!({ "connected": false, "label": "未分配代理 IP" })
    }
}

pub(super) fn shared(cx: &mut App, probe: fn(Option<IpAddr>, u64) -> Value) -> Entity<Monitor> {
    if let Some(monitor) = cx.try_global::<Shared>().and_then(|s| s.0.upgrade()) {
        return monitor;
    }
    if !cx.has_global::<ProxyReconnect>() {
        cx.set_global(ProxyReconnect::default());
    }
    let upgraded = crate::update_notes::upgraded();
    let monitor = cx.new(|cx: &mut Context<Monitor>| {
        cx.observe_global::<ProxyReconnect>(|this, cx| {
            this.status = reconnect_status(cx);
            cx.notify();
        })
        .detach();
        let poll = cx.spawn(async move |this, cx| {
            loop {
                let (revision, busy, assigned) = cx.update(|cx| {
                    let state = cx.global::<ProxyReconnect>();
                    (state.revision, state.running, cx.global::<SignedInUser>().expected_ip)
                });
                if !busy {
                    let mut status = cx.background_executor().spawn(async move { probe(assigned, revision) }).await;
                    if this
                        .update(cx, |this, cx| {
                            let state = cx.global::<ProxyReconnect>();
                            if state.revision != revision || state.running {
                                return;
                            }
                            if upgraded && status["connected"] == true {
                                crate::lan_workspace::restore_cindy_once(cx);
                            }
                            if let Some(error) = &state.error {
                                status["error"] = json!(error);
                            }
                            if this.status != status {
                                this.status = status;
                                cx.notify();
                            }
                        })
                        .is_err()
                    {
                        break;
                    }
                }
                cx.background_executor().timer(Duration::from_secs(5)).await;
            }
        });
        Monitor { status: reconnect_status(cx), _poll: poll }
    });
    cx.set_global(Shared(monitor.downgrade()));
    monitor
}

#[cfg(test)]
mod tests {
    use super::{Duration, IpAddr, ProxyReconnect, SignedInUser, Value, json, shared};
    use gpui::TestAppContext;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[gpui::test]
    fn windows_share_one_probe_until_the_last_observer_drops(cx: &mut TestAppContext) {
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        fn probe(_: Option<IpAddr>, revision: u64) -> Value {
            COUNT.fetch_add(1, Ordering::SeqCst);
            json!({"connected": false, "revision": revision})
        }
        COUNT.store(0, Ordering::SeqCst);
        let (first, second) = cx.update(|cx| {
            cx.set_global(SignedInUser { can_provision: false, account_hash: String::new(), delivery_pending: Default::default(),
                username: "qa".into(), display_name: None, expected_ip: None });
            (shared(cx, probe), shared(cx, probe))
        });
        cx.run_until_parked();
        assert_eq!(first.entity_id(), second.entity_id());
        assert_eq!(COUNT.load(Ordering::SeqCst), 1);
        drop(first);
        let tick = |cx: &mut TestAppContext| {
            cx.executor().advance_clock(Duration::from_secs(5));
            cx.run_until_parked();
        };
        tick(cx);
        assert_eq!(COUNT.load(Ordering::SeqCst), 2);
        cx.update(|cx| {
            let state = cx.global_mut::<ProxyReconnect>();
            state.running = true;
            state.revision += 1;
        });
        tick(cx);
        assert_eq!(COUNT.load(Ordering::SeqCst), 2);
        assert_eq!(cx.update(|cx| second.read(cx).status["reconnecting"].clone()), true);
        cx.update(|cx| {
            let state = cx.global_mut::<ProxyReconnect>();
            state.running = false;
            state.revision += 1;
        });
        tick(cx);
        assert_eq!(cx.update(|cx| second.read(cx).status["revision"].clone()), 2);
        drop(second);
        cx.update(|_| {});
        tick(cx);
        assert_eq!(COUNT.load(Ordering::SeqCst), 3);
        let reopened = cx.update(|cx| shared(cx, probe));
        cx.run_until_parked();
        assert_eq!(COUNT.load(Ordering::SeqCst), 4);
        drop(reopened);
    }
}
