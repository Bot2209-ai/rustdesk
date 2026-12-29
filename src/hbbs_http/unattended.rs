//! SAS Remote plans limit how many computers can be reached when nobody is there.
//!
//! A computer accepts its permanent password only while the accounts server says it is on
//! someone's plan. One-time passwords and the Accept button are never affected.
//!
//! Only branded builds enforce this: `res/sas/brand.py` fills in `ACCOUNTS_SERVER`.

use hbb_common::config::{self, Config, Status};
use serde_json::{json, Value};

const ACCOUNTS_SERVER: &str = "";

pub const LOGIN_MSG_NOT_ON_PLAN: &str = "This computer isn't set up for unattended access. Ask someone there to sign in to SAS Remote and set the permanent password again, or connect with the one-time password.";

const STATUS_KEY: &str = "sas_unattended";
/// Keeps computers reachable while the accounts server is down.
const GRACE_SECS: i64 = 7 * 24 * 3600;

/// The accounts server that limits this computer, or "" when there is no limit.
///
/// A computer that uses somebody's own server, with its own key, is not ours to limit.
pub fn accounts_server(custom_server: &str, key: &str) -> &'static str {
    if is_our_server(custom_server, key) {
        ACCOUNTS_SERVER
    } else {
        ""
    }
}

fn is_our_server(custom_server: &str, key: &str) -> bool {
    custom_server.is_empty() || key.is_empty() || key == config::RS_PUB_KEY
}

fn server() -> &'static str {
    accounts_server(
        &Config::get_option("custom-rendezvous-server"),
        &Config::get_option("key"),
    )
}

/// Whether the permanent password may be used, going by the server's last answer.
pub fn is_allowed() -> bool {
    server().is_empty() || still_valid(&Status::get(STATUS_KEY), now())
}

fn now() -> i64 {
    hbb_common::get_time() / 1000
}

/// `saved` is the time of the last "yes" from the server, or empty after a "no".
fn still_valid(saved: &str, now: i64) -> bool {
    saved
        .parse::<i64>()
        .map_or(false, |at| (now - at).abs() < GRACE_SECS)
}

/// Asks the server again and returns the up-to-date answer.
pub async fn refresh() -> bool {
    let server = server();
    if server.is_empty() {
        return true;
    }
    let body = json!({
        "id": Config::get_id(),
        "uuid": crate::encode64(hbb_common::get_uuid()),
    });
    let url = format!("{server}/api/sas/unattended/status");
    match crate::post_request_with_status(url, body.to_string(), "").await {
        Ok((status, text)) => match parse_answer(status, &text) {
            Some(true) => Status::set(STATUS_KEY, now().to_string()),
            Some(false) => Status::set(STATUS_KEY, String::new()),
            None => hbb_common::throttled_log!(
                crate::common::API_LOG_INTERVAL,
                warn,
                "Unexpected unattended access reply, status {status}"
            ),
        },
        Err(err) => hbb_common::throttled_log!(
            crate::common::API_LOG_INTERVAL,
            warn,
            "Failed to check unattended access: {err}"
        ),
    }
    is_allowed()
}

/// `None` when the reply is not a real answer, so an outage never counts as a "no".
fn parse_answer(status: u16, text: &str) -> Option<bool> {
    if status != 200 {
        return None;
    }
    serde_json::from_str::<Value>(text)
        .ok()?
        .get("allowed")?
        .as_bool()
}

/// Keeps the saved answer fresh. A "no" is also checked again when someone connects, so
/// this does not need to be quick.
#[cfg(not(target_os = "ios"))]
pub fn start() {
    use hbb_common::tokio::{self, time::sleep};
    use std::{sync::Once, time::Duration};

    #[tokio::main(flavor = "current_thread")]
    async fn run() {
        loop {
            if Config::has_permanent_password() {
                refresh().await;
            }
            sleep(Duration::from_secs(600)).await;
        }
    }

    static START: Once = Once::new();
    if !ACCOUNTS_SERVER.is_empty() {
        START.call_once(|| {
            std::thread::spawn(run);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_yes_lasts_through_an_outage_but_not_forever() {
        let now = 1_800_000_000;
        assert!(still_valid(&now.to_string(), now));
        assert!(still_valid(&(now - GRACE_SECS + 1).to_string(), now));
        assert!(!still_valid(&(now - GRACE_SECS).to_string(), now));
        assert!(!still_valid(&(now + GRACE_SECS).to_string(), now));
        assert!(!still_valid("", now));
        assert!(!still_valid("nonsense", now));
    }

    #[test]
    fn only_a_real_answer_counts() {
        assert_eq!(parse_answer(200, r#"{"allowed":true}"#), Some(true));
        assert_eq!(
            parse_answer(200, r#"{"allowed":false,"reason":"limit"}"#),
            Some(false)
        );
        assert_eq!(parse_answer(502, r#"{"allowed":false}"#), None);
        assert_eq!(parse_answer(200, "<html>maintenance</html>"), None);
        assert_eq!(parse_answer(200, "{}"), None);
    }

    #[test]
    fn own_servers_are_not_limited() {
        assert!(is_our_server("", ""));
        assert!(is_our_server("other.name", config::RS_PUB_KEY));
        assert!(is_our_server("other.name", ""));
        assert!(!is_our_server("other.name", "their-key"));
    }
}
