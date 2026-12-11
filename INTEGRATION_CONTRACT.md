# Br9lo ↔ Render integration contract

The Render service accepts only HTTPS requests authenticated with the private bearer token. The Pawn bridge must:

1. Read the private token from `scriptfiles/mkrp_voice/server_token.txt` (one line, 64 hex characters).
2. POST `https://sampvoice.onrender.com/api/server/heartbeat` every 1500 ms with `serverId=mkrp-br9lo-8424`, a unique instance ID, increasing sequence, Unix timestamp in milliseconds, and the complete current player snapshot.
3. POST `https://sampvoice.onrender.com/api/server/auth-code` when an eligible logged-in player requests `/voicecode`. The payload contains only username, player ID, and an 8-digit one-time code. No password/hash/account file is sent.
4. Set `Authorization: Bearer <VOICE_SERVER_TOKEN>` and `Content-Type: application/json` on both API requests.

The backend rejects missing/incorrect tokens, malformed snapshots, duplicate/out-of-order heartbeat sequences, stale timestamps, offline/muted players, and reused/expired login codes.

## Dependency required on Br9lo

The classic SA-MP `HTTP()` native is not used for TLS. This bridge requires the Linux i686 `https_samp.so` plugin and matching `https_samp.inc` from the upstream v1.0.0 release. The source archives provided by the owner do not contain that binary. Do not add an empty placeholder or Windows DLL in its place.

Upstream release: https://github.com/NullSablex/https_samp/releases/tag/v1.0.0

The upstream plugin documentation specifies Linux i686 and classic SA-MP plugin loading, but compatibility with the exact Br9lo Docker image still requires a live plugin-load test.
