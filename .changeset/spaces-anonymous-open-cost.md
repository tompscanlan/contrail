---
"@atmo-dev/contrail-spaces": patch
---

Open a public Space without a person in fewer database queries (on a small group Space, a first open from 46 to 25 queries, and a renewal from 28 to 9, counted as D1 bills them). Related reads are made as one query where the database can read them together (D1 and the SQLite adapter), a sync lease is taken and renewed in one statement, the credential and the watch are saved together, the authority's certificate, the approval and the watch update are committed together, and the application's `allowHost` veto is asked once per authorization instead of at every step. An anonymous renewal at the revision already processed, for a Space already public and whole, verifies the policy and approves the grant without reading the writer listing or the repos again; any difference takes the full pass. No storage layout change and no migration. Grants, revocation counts, checkpoints and the stored credential are written and compared as before.
