# OpenTamin release authority — owner lock (2026-12-10)

The public Open-Tamin/.github repository is now an estate-audit and public Kit supply repository, not a production executor. The previous production workflow and credential-based private checkout are retired. Its failed runs and reviewed release request remain in Git history. No personal access token, SSH deploy key, new source credential, token transfer, publication of private source or unprotected workaround is permitted.

The installed GitHub App covers both Open-Tamin repositories (installation 178771989, all repositories). It authorises GitHub API operations through the connected App. It does not inject its identity into a public repository's Actions runner. Native repository-scoped Actions identity is permitted only for that repository. The current private source remains in adopting state; no source lifecycle is reset.

## Recovery is fail-closed

Kit PR #309 merged repository-native adoption at 2c32fa2f63f09aec6aca8a236e0cd51a31c6d7d8; upstream archive publication succeeded. Native source migration is staged in platform PR #46, not activated. The remaining blocker is no longer absence of the upstream native adoption implementation: the Open-Tamin-owned mirror must contain the accepted Kit revision, and the source repository's protected production environment, branch policy, deployment and runtime authority and single-writer inventory must be verified. This controller remains read-only and must never regain production execution.

The source must stay adopting until a protected, explicit main workflow dispatch with all drills proves the sealed build, rollback inventory, backups, deployment, live APIs and restoration and monitoring drills. No new source credential, no invented READY and no bypass of canonical Kit admission. A draft activation PR must not merge before cutover prerequisites, because the production template also triggers on main pushes. The old central production environment is historical audit context only, not proof of authority in the source repository. Unknown administrative evidence means blocked.

## Read-only estate audit

The existing protected audit workflow observes Cloudflare ownership, rollback versions, current build and health, the protected Kish route and required credential presence, without private GitHub access or any mutation. Each independent predicate is evaluated even when another observation fails. Only name-level secret presence and sanitised evidence are retained. The runtime secret list is an explicitly historical projection of the last reviewed private release contract, not release authority. A live binding is not proof of the required protected input or equality of secret material.

The audit reports estateOk separately from releaseAllowed (always false in this repository). Passing an audit is neither a release admission nor a GA receipt. A failure in a sibling HTTP observation cannot hide an exposed asset. No raw private data, credential values or unrelated account resources are logged. The existing public Kit supply mirror remains unchanged.

Scope is only Open-Tamin/.github and Open-Tamin/platform. No changes to 007dude/parts or shared upstream Kit without separate owner-authorised scope.


## No-ruleset release authority: credential-isolated handoff (owner decision, 2026-12-11)

No GitHub Ruleset, paid plan, publication of the private source, PAT or SSH is required. The exact reviewed/tested source and an isolated single deployment writer are required. Source jobs remain without Cloudflare production capability. Existing controller stays read-only until all prerequisites are proven. The native source deployment proposal Open-Tamin/platform #46 is not an acceptable final solution.

Observed: Cloudflare Workers Builds trigger lists are empty for web, monitor, mail and comms; the private source repository configuration autofill GET returned HTTP 404. Do not infer an installed Cloudflare SCM connection or enable four independent writers. The existing ChatGPT GitHub App connection can read/write source through its API but no runner installation credential is exposed by it. Do not invent one.

Canonical proposed handoff uses GitHub's short-lived OIDC token and a separately pinned reusable attestor hosted in this controller. The build/test job has no OIDC capability and no Cloudflare secrets. The attestation job has id-token:write, never runs source-controlled code or consumes untrusted executable actions, and computes the digest over the exact private artifact acquired from its own run. Its audience binds that digest. The controller's trusted approval pins source main SHA, run ID/attempt and immutable attestor SHA; these are not caller inputs. The receiving boundary verifies JWT signature from GitHub's fixed issuer, exact immutable source identity, main, approved run and pinned job, digest, expiry, then reserves a one-time receipt atomically. The artifact must stay private; do not publish source, raw JWT or artifacts in this public repository. Receipt is not deployment permission.

`deploy/handoff.mjs` implements the crypto verification and durable-reservation interface, tested with real RSA signatures and negative cases. Still required: a pinned reusable workflow with separated jobs, private artifact transport/staging with bounded streaming digest, durable atomic receipt store (both token uniqueness and run/attempt uniqueness, expiry checked at write), trusted exact main/review/CI approval acquisition using the installed App, executor availability and credential isolation verified, canonical Kit sandbox/build/ship/drills and existing rollback/smoke/health checks, single-writer enforcement and live readback. Do not deploy this verifier alone or claim the source acquisition, storage or release is active. No change to live Worker configuration. GitHub OIDC documentation: https://docs.github.com/en/actions/reference/security/oidc and https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-with-reusable-workflows.


## Private staging implementation

One bounded source archive (8 MiB cap; observed tracked source ~3.2 MB before compression) from a pinned reusable workflow, split into archive and OIDC jobs. Neither job runs project code. The OIDC job uploads to the proposed fixed owner ingress URL, never a caller-selected destination. The private artifact stays in the source run and private R2; nothing is committed to this public controller. No Cloudflare credentials are passed to source jobs.

The ingress authenticates the exact pre-approved run and attestor, hashes actual bytes, reserves a D1 receipt before R2 storage, conditionally creates the content-addressed object, verifies R2 checksum/size and records an immutable staged checkpoint. A retry for identical approved bytes can recover after a write or checkpoint failure. Different bytes for the same run cannot replace the receipt. No approval, artifact read, delete or deployment route. Approvals must be entered by a separate trusted authority after exact main CI and review verification, never from the source run itself. Approval expiration is enforced; do not use this table as a general revocation mechanism. Staging is not production deployment.

Deployment still requires dedicated private D1/R2 resources, ingress activation, actual pinned workflow call and approved run, exact-source build/release and isolated production executor. No infrastructure changes are made by these source files. Existing Kit release guard requires a real supported execution mode; do not spoof GitHub environment variables or use a direct deploy bypass. The source workflow and production executor are not activated by this PR.
