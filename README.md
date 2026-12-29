# .github
## OpenTamin deployment branches

The release contract selects `production-opentamin` in this repository. Kit expects one selected branch called `main`. A tag with that name does not satisfy the check.

The controller and live audit record GitHub's current policy with read-only access. The live audit keeps `deployment-policy.json` separate from site health. If the GitHub response cannot be verified, the observation is unavailable. Neither observation admits a build or publishes a Worker.

From the reviewed main checkout, run `node .github/release-environment.mjs --check` to verify the rule. Only a verified main-only selection exits successfully. When the existing deployment environment has no branch restriction, the authorised administrator can run `node .github/release-environment.mjs --apply` with the existing GitHub App administrative context available to `gh api`. GitHub requires repository Administration write access for this operation. No workflow here invokes that mode.

The operation targets the existing environment ID. It will not replace other branch or tag patterns, change branch protection, set credentials, remove a reviewer or delete a rule. An unrestricted environment with other protections needs separate reconciliation. After any interrupted write, check the current setting. The same command resumes from an empty selection or does nothing when only main is present. Confirm the protected release operation and exact source evidence separately before requesting a build.
