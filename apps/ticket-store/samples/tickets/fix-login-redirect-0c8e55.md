---
id: fix-login-redirect-0c8e55
title: Fix the login redirect loop
repo: example/web
type: bug
state: open
created: 2026-12-10
pinned: true
held: false
unblocks: []
blocked_by: []
---

Signing in from a deep link sends the user back to the login page. Reproduce with an expired session.
