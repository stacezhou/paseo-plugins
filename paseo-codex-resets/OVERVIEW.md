Shows Codex reset cards as a compact list of local expiration dates and time remaining, in a separate **Codex 重置卡** card in Usage. Counts, account names, and repeated card titles are omitted. Near-expiry dates are highlighted.

The single **使用重置卡** button sits at the bottom right. It opens confirmation for the earliest-expiring redeemable card; non-expiring cards are used last. Only final confirmation redeems a card. The **Codex 重置卡** command center entry is an alternative entry point.

Uses local Codex `auth.json` credentials, including `CODEX_HOME`; credentials stay on the host. The Desktop/Web styling and button rely on Paseo’s private Usage DOM/React structure and require verified host/account context. Native mobile action buttons are not supported.

Requires Paseo `>=0.18.2`, plugins enabled, and a Codex ChatGPT login (`codex login`).
