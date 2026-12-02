#!/usr/bin/env bash
# One-time account setup for aws-genai-pocs. Safe to re-run (idempotent).
# Designed for AWS CloudShell (already authenticated); works anywhere with AWS CLI v2.
#
#   bash bootstrap.sh you@example.com
#
# Creates / updates:
#   1. S3 bucket for Terraform state (versioned, encrypted, private, TLS-only)
#   2. GitHub Actions OIDC provider
#   3. IAM deploy role trusted only by <repo>:<branch>, with a scoped policy
#   4. AWS Budgets monthly cost alert (email)
set -euo pipefail

EMAIL="${1:-}"
REGION="${REGION:-ap-south-1}"
PREFIX="${PREFIX:-genai-pocs}"
GITHUB_REPO="${GITHUB_REPO:-MadhavSake/aws-genai-pocs-medium}"
GITHUB_BRANCH="${GITHUB_BRANCH:-main}"
# GitHub puts immutable IDs in the OIDC sub claim: repo:OWNER@OWNER_ID/REPO@REPO_ID:ref:...
# Find them with: gh api repos/OWNER/REPO --jq '.owner.id, .id'. Empty = legacy format.
GITHUB_OWNER_ID="${GITHUB_OWNER_ID:-109482275}"
GITHUB_REPO_ID="${GITHUB_REPO_ID:-1478858873}"
PATTERN="${PATTERN:-genai-poc0*}"   # names of POC resources the deploy role may manage
PATTERN2="${PATTERN2:-genai-poc1*}" # POC 10+ (genai-poc10-...); must not match the deploy role itself
BUDGET_USD="${BUDGET_USD:-50}"
CREATE_BUDGET="${CREATE_BUDGET:-true}"   # false in an org member account without Budgets access
SECONDARY_REGION="${SECONDARY_REGION:-us-east-1}"   # for features not yet in REGION (e.g. AgentCore)

if [[ -z "$EMAIL" ]]; then
  echo "usage: bash bootstrap.sh <budget-alert-email>" >&2
  exit 1
fi

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
BUCKET="${PREFIX}-tfstate-${ACCOUNT_ID}"
ROLE_NAME="${PREFIX}-github-deploy"
if [[ -n "$GITHUB_OWNER_ID" && -n "$GITHUB_REPO_ID" ]]; then
  OIDC_SUB="repo:${GITHUB_REPO%%/*}@${GITHUB_OWNER_ID}/${GITHUB_REPO#*/}@${GITHUB_REPO_ID}:ref:refs/heads/${GITHUB_BRANCH}"
else
  OIDC_SUB="repo:${GITHUB_REPO}:ref:refs/heads/${GITHUB_BRANCH}"
fi
OIDC_HOST="token.actions.githubusercontent.com"
OIDC_ARN="arn:aws:iam::${ACCOUNT_ID}:oidc-provider/${OIDC_HOST}"
BUDGET_NAME="${PREFIX}-monthly"
TAGS='[{"Key":"Project","Value":"aws-genai-pocs"},{"Key":"Stack","Value":"bootstrap"},{"Key":"ManagedBy","Value":"bootstrap.sh"}]'

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
log() { printf '\n==> %s\n' "$*"; }

echo "Account: ${ACCOUNT_ID}   Region: ${REGION}   Repo: ${GITHUB_REPO}@${GITHUB_BRANCH}"

# ---------------------------------------------------------------------------
# 1. Terraform state bucket
# ---------------------------------------------------------------------------
log "State bucket: ${BUCKET}"
if aws s3api head-bucket --bucket "$BUCKET" 2>/dev/null; then
  echo "exists"
else
  aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" \
    --create-bucket-configuration "LocationConstraint=${REGION}" >/dev/null
  echo "created"
fi

aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-ownership-controls --bucket "$BUCKET" \
  --ownership-controls 'Rules=[{ObjectOwnership=BucketOwnerEnforced}]'
aws s3api put-bucket-versioning --bucket "$BUCKET" --versioning-configuration Status=Enabled
aws s3api put-bucket-encryption --bucket "$BUCKET" --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
aws s3api put-bucket-lifecycle-configuration --bucket "$BUCKET" --lifecycle-configuration '{
  "Rules":[{"ID":"expire-old-state-versions","Status":"Enabled","Filter":{},
    "NoncurrentVersionExpiration":{"NoncurrentDays":30},
    "AbortIncompleteMultipartUpload":{"DaysAfterInitiation":7}}]}' >/dev/null
aws s3api put-bucket-policy --bucket "$BUCKET" --policy "{
  \"Version\":\"2012-10-17\",
  \"Statement\":[{\"Sid\":\"DenyInsecureTransport\",\"Effect\":\"Deny\",\"Principal\":\"*\",\"Action\":\"s3:*\",
    \"Resource\":[\"arn:aws:s3:::${BUCKET}\",\"arn:aws:s3:::${BUCKET}/*\"],
    \"Condition\":{\"Bool\":{\"aws:SecureTransport\":\"false\"}}}]}"
aws s3api put-bucket-tagging --bucket "$BUCKET" --tagging "{\"TagSet\":${TAGS}}"
echo "hardened (private, versioned, encrypted, TLS-only)"

# ---------------------------------------------------------------------------
# 2. GitHub OIDC provider
# ---------------------------------------------------------------------------
log "GitHub OIDC provider"
if aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$OIDC_ARN" >/dev/null 2>&1; then
  echo "exists"
else
  # AWS validates GitHub's certificate itself; the thumbprints are required by
  # older CLI versions only.
  aws iam create-open-id-connect-provider \
    --url "https://${OIDC_HOST}" \
    --client-id-list sts.amazonaws.com \
    --thumbprint-list 6938fd4d98bab03faadb97b34396831e3780aea1 1c58a3a8518e8759bf075b76b750d4f2df264fcd \
    --tags "$TAGS" >/dev/null
  echo "created"
fi

# ---------------------------------------------------------------------------
# 3. Deploy role
# ---------------------------------------------------------------------------
log "Deploy role: ${ROLE_NAME}"
cat >"$TMP/trust.json" <<EOF
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Federated": "${OIDC_ARN}" },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": {
        "${OIDC_HOST}:aud": "sts.amazonaws.com",
        "${OIDC_HOST}:sub": "${OIDC_SUB}"
      }
    }
  }]
}
EOF

A="${ACCOUNT_ID}"
P="${PATTERN}"
P2="${PATTERN2}"
# Regions the deploy role may act in: the main Region plus a secondary one for
# features that launch there first (e.g. AgentCore). Global services are exempt.
R1="${REGION}"
R2="${SECONDARY_REGION}"
cat >"$TMP/policy.json" <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "OnlyAllowedRegions", "Effect": "Deny",
      "NotAction": ["iam:*", "sts:*", "cloudfront:*", "wafv2:*", "budgets:*", "ce:*",
                    "bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"],
      "Resource": "*",
      "Condition": { "StringNotEquals": { "aws:RequestedRegion": ["${R1}", "${R2}"] } } },

    { "Sid": "StateBucketList", "Effect": "Allow", "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::${BUCKET}" },
    { "Sid": "StateObjects", "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::${BUCKET}/*" },

    { "Sid": "PocBuckets", "Effect": "Allow", "Action": "s3:*",
      "Resource": ["arn:aws:s3:::${P}", "arn:aws:s3:::${P}/*"] },
    { "Sid": "PocVectorBuckets", "Effect": "Allow", "Action": "s3vectors:*",
      "Resource": ["arn:aws:s3vectors:*:${A}:bucket/${P}", "arn:aws:s3vectors:*:${A}:bucket/${P}/*"] },
    { "Sid": "PocFunctions", "Effect": "Allow", "Action": "lambda:*",
      "Resource": ["arn:aws:lambda:*:${A}:function:${P}", "arn:aws:lambda:*:${A}:layer:${P}*"] },
    { "Sid": "PocTables", "Effect": "Allow", "Action": "dynamodb:*",
      "Resource": ["arn:aws:dynamodb:*:${A}:table/${P}", "arn:aws:dynamodb:*:${A}:table/${P}/*"] },
    { "Sid": "PocStateMachines", "Effect": "Allow", "Action": "states:*",
      "Resource": ["arn:aws:states:*:${A}:stateMachine:${P}", "arn:aws:states:*:${A}:execution:${P}:*"] },
    { "Sid": "PocLogGroups", "Effect": "Allow", "Action": "logs:*",
      "Resource": ["arn:aws:logs:*:${A}:log-group:*${P}", "arn:aws:logs:*:${A}:log-group:*${P}:*"] },
    { "Sid": "PocParameters", "Effect": "Allow", "Action": "ssm:*",
      "Resource": "arn:aws:ssm:*:${A}:parameter/${P}" },
    { "Sid": "PocSecrets", "Effect": "Allow", "Action": "secretsmanager:*",
      "Resource": "arn:aws:secretsmanager:*:${A}:secret:${P}" },
    { "Sid": "PocContainerRepos", "Effect": "Allow", "Action": "ecr:*",
      "Resource": "arn:aws:ecr:*:${A}:repository/${P}" },
    { "Sid": "PocDashboardsAlarms", "Effect": "Allow", "Action": "cloudwatch:*",
      "Resource": ["arn:aws:cloudwatch::${A}:dashboard/${P}", "arn:aws:cloudwatch:*:${A}:alarm:${P}"] },

    { "Sid": "PocRolesAndPolicies", "Effect": "Allow", "Action": "iam:*",
      "Resource": ["arn:aws:iam::${A}:role/${P}", "arn:aws:iam::${A}:policy/${P}"] },
    { "Sid": "ServiceLinkedRoles", "Effect": "Allow", "Action": ["iam:CreateServiceLinkedRole", "iam:GetRole"],
      "Resource": "arn:aws:iam::${A}:role/aws-service-role/*" },

    { "Sid": "PocKmsKeysTagged", "Effect": "Allow", "Action": "kms:*", "Resource": "*",
      "Condition": { "StringEquals": { "aws:ResourceTag/Project": "aws-genai-pocs" } } },
    { "Sid": "PocKmsCreate", "Effect": "Allow",
      "Action": ["kms:CreateKey", "kms:TagResource", "kms:ListKeys", "kms:ListAliases"], "Resource": "*" },
    { "Sid": "PocKmsAliases", "Effect": "Allow", "Action": ["kms:CreateAlias", "kms:DeleteAlias", "kms:UpdateAlias"],
      "Resource": ["arn:aws:kms:*:${A}:alias/${P}", "arn:aws:kms:*:${A}:key/*"] },

    { "Sid": "PocNetworking", "Effect": "Allow",
      "Action": ["ec2:Describe*", "ec2:*Vpc*", "ec2:*Subnet*", "ec2:*SecurityGroup*", "ec2:*RouteTable*",
                 "ec2:*Route", "ec2:CreateTags", "ec2:DeleteTags", "ec2:*NetworkInterface*"],
      "Resource": "*" },

    { "Sid": "Poc1xRolesAndPolicies", "Effect": "Allow", "Action": "iam:*",
      "Resource": ["arn:aws:iam::${A}:role/${P2}", "arn:aws:iam::${A}:policy/${P2}"] },
    { "Sid": "Poc1xEks", "Effect": "Allow", "Action": "eks:*",
      "Resource": ["arn:aws:eks:*:${A}:cluster/${P2}", "arn:aws:eks:*:${A}:nodegroup/${P2}/*",
                   "arn:aws:eks:*:${A}:addon/${P2}/*", "arn:aws:eks:*:${A}:access-entry/${P2}/*",
                   "arn:aws:eks:*:${A}:podidentityassociation/${P2}/*"] },
    { "Sid": "Poc1xData", "Effect": "Allow", "Action": ["dynamodb:*", "ssm:*", "ecr:*", "logs:*"],
      "Resource": ["arn:aws:dynamodb:*:${A}:table/${P2}", "arn:aws:dynamodb:*:${A}:table/${P2}/*",
                   "arn:aws:ssm:*:${A}:parameter/${P2}", "arn:aws:ecr:*:${A}:repository/${P2}",
                   "arn:aws:logs:*:${A}:log-group:*${P2}", "arn:aws:logs:*:${A}:log-group:*${P2}:*"] },
    { "Sid": "Poc1xInternetGateways", "Effect": "Allow", "Action": "ec2:*InternetGateway*", "Resource": "*" },
    { "Sid": "EksReadOnly", "Effect": "Allow", "Action": ["eks:Describe*", "eks:List*"], "Resource": "*" },
    { "Sid": "Poc1xReadOnly", "Effect": "Allow", "Action": ["elasticloadbalancing:Describe*", "ecr:DescribeRepositories"], "Resource": "*" },
    { "Sid": "Poc1xControllerLoadBalancers", "Effect": "Allow",
      "Action": ["elasticloadbalancing:DeleteLoadBalancer", "elasticloadbalancing:DeleteTargetGroup"], "Resource": "*",
      "Condition": { "StringLike": { "aws:ResourceTag/elbv2.k8s.aws/cluster": "${P2}" } } },

    { "Sid": "GenAiServices", "Effect": "Allow",
      "Action": ["bedrock:*", "bedrock-agentcore:*", "aoss:*", "cognito-idp:*", "apigateway:*",
                 "wafv2:*", "cloudfront:*", "xray:*"],
      "Resource": "*" },

    { "Sid": "ListOnlyApis", "Effect": "Allow",
      "Action": ["logs:DescribeLogGroups", "ssm:DescribeParameters", "secretsmanager:ListSecrets",
                 "ecr:GetAuthorizationToken", "cloudwatch:Describe*", "cloudwatch:List*", "cloudwatch:Get*",
                 "states:List*", "states:ValidateStateMachineDefinition", "lambda:List*", "lambda:GetAccountSettings", "dynamodb:List*",
                 "s3vectors:List*", "iam:ListPolicies", "iam:ListRoles"],
      "Resource": "*" }
  ]
}
EOF

if aws iam get-role --role-name "$ROLE_NAME" >/dev/null 2>&1; then
  aws iam update-assume-role-policy --role-name "$ROLE_NAME" --policy-document "file://$TMP/trust.json"
  echo "exists, trust policy updated"
else
  aws iam create-role --role-name "$ROLE_NAME" \
    --assume-role-policy-document "file://$TMP/trust.json" \
    --max-session-duration 3600 \
    --description "GitHub Actions deploy role for ${GITHUB_REPO}" \
    --tags "$TAGS" >/dev/null
  echo "created"
fi
aws iam put-role-policy --role-name "$ROLE_NAME" --policy-name deploy-poc-stacks \
  --policy-document "file://$TMP/policy.json"
ROLE_ARN="$(aws iam get-role --role-name "$ROLE_NAME" --query Role.Arn --output text)"
echo "permissions applied"

# ---------------------------------------------------------------------------
# 4. Monthly budget alert
#    Credits are excluded, so alerts track real usage even while free-tier or
#    promotional credits bring the invoice to zero.
# ---------------------------------------------------------------------------
log "Budget: ${BUDGET_NAME} (USD ${BUDGET_USD}/month)"
cat >"$TMP/budget.json" <<EOF
{ "BudgetName": "${BUDGET_NAME}", "BudgetType": "COST", "TimeUnit": "MONTHLY",
  "BudgetLimit": { "Amount": "${BUDGET_USD}", "Unit": "USD" },
  "CostTypes": { "IncludeCredit": false, "IncludeRefund": false } }
EOF
notification() { # type threshold
  printf '{"Notification":{"NotificationType":"%s","ComparisonOperator":"GREATER_THAN","Threshold":%s,"ThresholdType":"PERCENTAGE"},"Subscribers":[{"SubscriptionType":"EMAIL","Address":"%s"}]}' "$1" "$2" "$EMAIL"
}
echo "[$(notification ACTUAL 50),$(notification ACTUAL 80),$(notification FORECASTED 100)]" >"$TMP/notifications.json"

if [[ "$CREATE_BUDGET" != "true" ]]; then
  echo "skipped (CREATE_BUDGET=${CREATE_BUDGET})"
elif aws budgets describe-budget --account-id "$ACCOUNT_ID" --budget-name "$BUDGET_NAME" >/dev/null 2>&1; then
  aws budgets update-budget --account-id "$ACCOUNT_ID" --new-budget "file://$TMP/budget.json" \
    && echo "exists, limit updated (alert recipients unchanged)" \
    || echo "WARNING: could not update the budget (no Budgets permission?); everything else is done" >&2
else
  # In an organization member account Budgets may be denied by IAM or an SCP; do not fail the bootstrap.
  aws budgets create-budget --account-id "$ACCOUNT_ID" --budget "file://$TMP/budget.json" \
    --notifications-with-subscribers "file://$TMP/notifications.json" \
    && echo "created; alerts at 50% and 80% actual, 100% forecasted" \
    || echo "WARNING: could not create the budget (no Budgets permission?); everything else is done" >&2
fi

# ---------------------------------------------------------------------------
cat <<EOF

Done.

GitHub repository variables (Settings -> Secrets and variables -> Actions -> Variables):
  AWS_DEPLOY_ROLE_ARN = ${ROLE_ARN}
  TF_STATE_BUCKET     = ${BUCKET}
  AWS_REGION          = ${REGION}

backend.hcl for local Terraform runs:
  bucket       = "${BUCKET}"
  key          = "<poc>/<stack>/terraform.tfstate"
  region       = "${REGION}"
  encrypt      = true
  use_lockfile = true
EOF
