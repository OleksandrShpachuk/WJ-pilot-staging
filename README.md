# WJ App — STAGING v0.6.0

Isolated UI staging build from WJ-pilot feature/ui-v0.6.0 (70b6078f49a915d822ee72157928606fdcc2ab41).

**Synthetic data only. Do not upload workplace files or enter real stamps.**

- No production API or credentials. A local IndexedDB mock implements journal, revision, archive, and map actions. Same-device testing only; cross-device sync is not verified or available in this build.
- Dedicated localStorage prefix `wj-staging:`, IndexedDB `wj-staging-api-v1` and `wj-staging-maps`, and service-worker cache `wj-staging-cache-`.
- Synthetic project 99999-01; imported test workbooks must use 99000–99999 project numbers.
- Pages uses relative paths and a separate service-worker scope. No production backend scripts or journals copied.
