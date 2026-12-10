# OpenTamin release authority — owner lock (2026-12-10)

The public Open-Tamin/.github repository is now an estate-audit and public Kit supply repository, not a production executor. The previous production workflow and credential-based private checkout are retired. Its failed runs and reviewed release request remain in Git history. No personal access token, SSH deploy key, new source credential, token transfer, publication of private source or unprotected workaround is permitted.

The installed GitHub App covers both Open-Tamin repositories (installation 178771989, all repositories). It authorises GitHub API operations through the connected App. It does not inject its identity into a public repository's Actions runner. Native repository-scoped Actions identity is permitted only for that repository. The current private source remains in adopting state; no source lifecycle is reset.

## Recovery is fail-closed

The current upstream Kit release contract requires a central deployer for existing-production adoption: packages/cli/src/release/check.js bootstrapProblems and packages/cli/src/release/run.js adoptExisting; central-mode workflow validation also assumes a separately authenticated SSH source checkout. Local mode requires unchanged upstream production and drift templates. Do not edit a vendored Kit, bypass canon, fabricate READY or bootstrap an existing estate to avoid these requirements.

The canonical next step is a reviewed upstream Kit capability for same-repository adoption (or a real authorised installed-App execution path supported by the Kit), with exact merged SHA, verified equivalent protected environment, one writer, no source credential, full scope admission, pre-migration backup, sealed build/test/visual QA, actual deployment, restoration and monitor drills, live API and protected surface smoke, and reviewed durable records. No second production controller. The existing production environment settings and required credential material must be attested before any migration; no new source credential may be provisioned. Until then release execution is BLOCKED, including rollback mutations. This does not stop existing live Workers from serving.

## Read-only estate audit

The existing protected audit workflow observes Cloudflare ownership, rollback versions, current build and health, the protected Kish route and required credential presence, without private GitHub access or any mutation. Each independent predicate is evaluated even when another observation fails. Only name-level secret presence and sanitised evidence are retained. The runtime secret list is an explicitly historical projection of the last reviewed private release contract, not release authority. A live binding is not proof of the required protected input or equality of secret material.

The audit reports estateOk separately from releaseAllowed (always false in this repository). Passing an audit is neither a release admission nor a GA receipt. A failure in a sibling HTTP observation cannot hide an exposed asset. No raw private data, credential values or unrelated account resources are logged. The existing public Kit supply mirror remains unchanged.

Scope is only Open-Tamin/.github and Open-Tamin/platform. No changes to 007dude/parts or shared upstream Kit without separate owner-authorised scope.
