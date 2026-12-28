# Tether
1. Install Node.js 24 or newer.
2. In this folder run `node server.js`
3. Open http://localhost:3000. Use a second browser (or a private window) for a second account.

## Putting it online
Use a host with a persistent disk, put it behind HTTPS, and set `SECURE=1`.
`PORT` and `DATA_DIR` can also be set.

## Before real users
- Messages and files are not encrypted by the app.
- Anyone who can reach the site can create an account and message anyone.
- No blocking, reporting, password reset or storage quotas yet.
- Rate limits use the IP address; behind a proxy all users share it.
- Screenshots and copying of viewed content cannot be prevented. The watermark and blur only discourage them.
