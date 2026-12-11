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
