---
id: cut-api-calls-by-caching-4b9d1e
title: Cache the repo listing to cut API calls
repo: example/service
type: efficiency
state: open
created: 2026-11-20
pinned: false
held: false
portfolio: false
unblocks: []
blocked_by: []
saves:
  resource: GitHub REST calls per hour
  today: 600
  expected: 120
  source: rate-limit log, sampled over one day
---

The repo listing is fetched on every tick. Cache it for ten minutes.
