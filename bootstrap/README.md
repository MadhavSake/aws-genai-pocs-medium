# bootstrap

One-time, per-account setup shared by every POC. It is a plain AWS CLI script, so it runs in **AWS CloudShell** with no local tooling. After this, every deploy goes through GitHub Actions.

`bootstrap.sh` creates or updates (safe to re-run):

| Resource | Details |
|---|---|
| Terraform state bucket `genai-pocs-tfstate-<account-id>` | Versioned, AES-256 encrypted, public access blocked, TLS-only policy, old versions expire after 30 days. Stacks use S3 native locking (`use_lockfile`), so no DynamoDB lock table. |
| GitHub OIDC provider | `token.actions.githubusercontent.com`, skipped if it already exists |
| Deploy role `genai-pocs-github-deploy` | Assumable only by workflows on `main` of `MadhavSake/aws-genai-pocs-medium`. No access keys in GitHub. |
| AWS Budgets `genai-pocs-monthly` | USD 50/month for the whole POC series; emails at 50% and 80% actual, 100% forecasted |

## Using it from your own fork

The defaults trust **this** repository only. In a fork, set `GitHubRepo` (`owner/name`), `GitHubOwnerId` and `GitHubRepoId` to your fork's values (see "OIDC subject format" below), or the deploy role cannot be assumed.

## Running in an organization (company) AWS account

If the account belongs to your company rather than to you, check these first:

- **Permissions:** you need to create IAM roles, an OIDC provider (unless it exists), an S3 bucket and a CloudFormation stack. An SSO/permission set with only read or limited rights cannot run it; ask the account admin to run it or to grant those rights.
- **GitHub OIDC provider:** company accounts often already have `token.actions.githubusercontent.com` (IAM → Identity providers). If it is listed, set `CreateGitHubOidcProvider=false` (the script skips it on its own). The provider is account-wide; deleting this stack with `false` leaves it alone.
- **Budget:** member accounts may not allow AWS Budgets. Set `CreateBudget=false` (CloudFormation) or `CREATE_BUDGET=false` (script) if it is denied; the script only warns.
- **SCPs:** an organization SCP can deny Regions or services (Bedrock, AgentCore, us-east-1). Run `bedrock access check` first; an `explicit deny ... service control policy` error must be fixed by the org admin, not in this repo.
- **Names:** everything uses the `genai-pocs` / `genai-poc0*` / `genai-poc1*` prefixes, so it does not touch other workloads in the account. `inventory` after every destroy.

## Option A: CloudFormation console (no CLI at all)

`bootstrap-cfn.yaml` creates exactly the same resources as `bootstrap.sh`.

1. Console → region **ap-south-1** → **CloudFormation → Create stack → With new resources**.
2. **Upload a template file** → choose `bootstrap-cfn.yaml` → Next.
3. Stack name `genai-pocs-bootstrap`; set `BudgetAlertEmail` (and `MonthlyBudgetUsd` if you want); leave the rest as default. If IAM → Identity providers already lists `token.actions.githubusercontent.com`, set `CreateGitHubOidcProvider` to `false`.
4. Next → Next → tick **I acknowledge that AWS CloudFormation might create IAM resources with custom names** → Submit.
5. When the stack shows `CREATE_COMPLETE`, open the **Outputs** tab and copy the three values into the GitHub repository variables.

Deleting the stack removes the role, OIDC provider and budget; the state bucket is retained on purpose.

### OIDC subject format

GitHub puts immutable IDs in the OIDC `sub` claim:
`repo:MadhavSake@109482275/aws-genai-pocs-medium@1478858873:ref:refs/heads/main`. The trust policy matches that exact value, so renaming the repo or recreating it under the same name cannot assume the role. For another repo, get the IDs with `gh api repos/OWNER/REPO --jq '.owner.id, .id'` and set `GitHubOwnerId` / `GitHubRepoId` (or `GITHUB_OWNER_ID` / `GITHUB_REPO_ID` for the script). The deploy workflow prints the `sub` it presents as a notice, which helps when AssumeRoleWithWebIdentity is denied.

## Option B: CloudShell script

1. Open the AWS Console in **ap-south-1 (Mumbai)** and click the CloudShell icon (top bar).
2. Get the script into CloudShell, either way:
   - On GitHub open `bootstrap/bootstrap.sh` → **Download raw file**, then in CloudShell **Actions → Upload file**; or
   - paste it: `cat > bootstrap.sh` → paste → `Ctrl+D`.
3. Run it with the email that should get budget alerts:

   ```bash
   bash bootstrap.sh you@example.com
   ```

4. Copy the three values it prints into GitHub: **Settings → Secrets and variables → Actions → Variables → New repository variable**
   - `AWS_DEPLOY_ROLE_ARN`
   - `TF_STATE_BUCKET`
   - `AWS_REGION`
5. Confirm the subscription email from AWS Budgets, otherwise alerts are not delivered.

Overrides via environment variables: `REGION`, `SECONDARY_REGION` (default `us-east-1`), `PREFIX`, `GITHUB_REPO`, `GITHUB_BRANCH`, `PATTERN`, `BUDGET_USD`, for example `BUDGET_USD=30 bash bootstrap.sh you@example.com`.

## Deploy role permissions

The policy covers every planned POC (chatbot, Guardrails, RAG, Agents/AgentCore, observability) so it does not need to be re-approved for each one.

| Scope | Services |
|---|---|
| Only resources named `genai-poc0*` | S3, S3 Vectors, Lambda, DynamoDB, Step Functions, CloudWatch Logs, dashboards and alarms, SSM parameters, Secrets Manager, ECR, IAM roles and policies |
| Only KMS keys tagged `Project=aws-genai-pocs` | KMS (plus creating keys and `genai-poc0*` aliases) |
| Service-level (these services use ID-based ARNs) | Bedrock, Bedrock AgentCore, OpenSearch Serverless, Cognito, API Gateway, WAF, CloudFront, X-Ray |
| Networking | VPCs, subnets, security groups, route tables, VPC endpoints (no EC2 instances) |
| Regions | Everything regional is denied outside `REGION` and `SECONDARY_REGION` |

It can create IAM roles inside that pattern, so anyone who can push to `main` can effectively grant themselves broad access. That is acceptable for a single-owner POC repo with branch protection; a production setup adds an IAM permissions boundary and separate plan/apply roles.

## Clean up (end of the series)

Destroy all POC stacks first, then delete the budget, the role (`deploy-poc-stacks` inline policy first), the OIDC provider if nothing else uses it, and finally the state bucket after emptying all object versions.

## Notes

- Budgets alert; they do not cap spend. Destroy stacks you are not using.
- Re-running updates the trust and permission policies and the budget limit. To change alert recipients, edit the budget in the console.
