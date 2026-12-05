# P2-AUTH-04b — offline Brevo adapter candidate

Status: **PARTIAL / LIVE DELIVERY BLOCKED**. This task does not depend on the open Google exchange PR. The accepted architecture calls for Brevo HTTPS, no paid fallback, pre-send durable quotas, and actual free-account validation.

- Fixed endpoint: https://api.brevo.com/v3/smtp/email. Official reference: https://developers.brevo.com/reference/send-transac-email.
- Each attempted transport send uses the existing BudgetedEmailSender (180 general / 60 recovery per UTC day). LINK_PASSWORD uses general quota. No retries or refunds after uncertain sends.
- Account-global readiness must fail closed until actual plan, sender, reset interval, shared allowance and five-minute delivery are verified. No new server flag, production runtime, or HTTP route has been enabled.
- One recipient, fixed plain-text templates, no custom URLs or client-supplied headers, no redirects, no OTP/correlation/provider body in returned outcomes. 201 with bounded valid response means provider acceptance only.
- Two active operations and a five-second caller deadline; delayed reservation cannot trigger a send after deadline. Pending work occupies its slot until it settles. The monotonic deadline and account-global readiness are checked again before network dispatch; already spent reservations are not refunded. No provider call during tests.
- Live release gate: record free account dashboard allowance and reset semantics; demonstrate verified sender and controlled inbox within five minutes; account for other sends and boundary bursts. If reset alignment cannot be proven, add a durable rolling-24-hour gate under separate authorization. Brevo can queue transactional mail after plan limits, so HTTP acceptance cannot establish timely arrival. See https://help.brevo.com/hc/en-us/articles/8292912279954-Add-or-remove-emails-from-your-plan.
- Keep credentials in server configuration outside Git and chat. No spend, domain purchase, paid fallback, actual account modification or delivery attempted.
- Integration with global pre-lookup readiness and production password runtime remains separate. Existing architecture, schema and quota policy are unchanged. Independent review and provider evidence remain required.
