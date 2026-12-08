# Pipeline: S3 notification -> start Lambda -> Step Functions (extract ->
# validate -> mask) -> DynamoDB, plus the UI/API Lambda. All five functions
# share one zip; each has its own role with only the access it needs.

data "aws_region" "current" {}

locals {
  region             = data.aws_region.current.region
  state_machine_name = "${var.name_prefix}-pipeline"
  # Built from the name (not the resource) so the start function can reference
  # it without a dependency cycle.
  state_machine_arn = "arn:aws:states:${local.region}:${local.account_id}:stateMachine:${local.state_machine_name}"

  functions = {
    start    = { handler = "start.handler", timeout = 30, memory = 256 }
    extract  = { handler = "extract.handler", timeout = 90, memory = 512 }
    validate = { handler = "validate.handler", timeout = 30, memory = 256 }
    mask     = { handler = "mask.handler", timeout = 60, memory = 256 }
    api      = { handler = "api.handler", timeout = 30, memory = 512 }
  }

  lambda_files = fileset("${path.module}/../app/lambda", "*.mjs")
}

# ---------------------------------------------------------------------------
# Code bundle
# ---------------------------------------------------------------------------
data "archive_file" "code" {
  type        = "zip"
  output_path = "${path.module}/.build/${var.name_prefix}.zip"

  dynamic "source" {
    for_each = local.lambda_files
    content {
      content  = file("${path.module}/../app/lambda/${source.value}")
      filename = source.value
    }
  }
  source {
    content  = file("${path.module}/../app/web/index.html")
    filename = "index.html"
  }
}

# ---------------------------------------------------------------------------
# IAM: one role per function
# ---------------------------------------------------------------------------
data "aws_iam_policy_document" "lambda_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "fn" {
  for_each           = local.functions
  name               = "${var.name_prefix}-${each.key}-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

data "aws_iam_policy_document" "start" {
  statement {
    sid       = "StartPipeline"
    actions   = ["states:StartExecution"]
    resources = [local.state_machine_arn]
  }
}

data "aws_iam_policy_document" "extract" {
  # Synchronous Textract reads the S3 object with the caller's permissions.
  statement {
    sid       = "ReadUploads"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.docs.arn}/incoming/*"]
  }
  statement {
    sid       = "WriteResults"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.docs.arn}/results/*"]
  }
  statement {
    sid       = "Textract"
    actions   = ["textract:AnalyzeExpense", "textract:AnalyzeDocument", "textract:AnalyzeID"]
    resources = ["*"]
  }
}

data "aws_iam_policy_document" "validate" {
  statement {
    sid       = "ReadResults"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.docs.arn}/results/*"]
  }
}

data "aws_iam_policy_document" "mask" {
  statement {
    sid       = "Results"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${aws_s3_bucket.docs.arn}/results/*"]
  }
  statement {
    sid       = "Comprehend"
    actions   = ["comprehend:DetectPiiEntities"]
    resources = ["*"]
  }
  statement {
    sid       = "Record"
    actions   = ["dynamodb:PutItem"]
    resources = [aws_dynamodb_table.documents.arn]
  }
}

data "aws_iam_policy_document" "api" {
  statement {
    sid       = "Records"
    actions   = ["dynamodb:Scan", "dynamodb:GetItem", "dynamodb:DeleteItem"]
    resources = [aws_dynamodb_table.documents.arn]
  }
  statement {
    sid       = "Upload"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.docs.arn}/incoming/*"]
  }
  # Purge: delete one document's upload and results.
  statement {
    sid       = "PurgeList"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.docs.arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["results/*", "incoming/*"]
    }
  }
  statement {
    sid       = "PurgeDelete"
    actions   = ["s3:DeleteObject"]
    resources = ["${aws_s3_bucket.docs.arn}/incoming/*", "${aws_s3_bucket.docs.arn}/results/*"]
  }
}

locals {
  function_policies = {
    start    = data.aws_iam_policy_document.start.json
    extract  = data.aws_iam_policy_document.extract.json
    validate = data.aws_iam_policy_document.validate.json
    mask     = data.aws_iam_policy_document.mask.json
    api      = data.aws_iam_policy_document.api.json
  }
}

resource "aws_cloudwatch_log_group" "fn" {
  for_each          = local.functions
  name              = "/aws/lambda/${var.name_prefix}-${each.key}"
  retention_in_days = var.log_retention_days
}

data "aws_iam_policy_document" "logs" {
  for_each                = local.functions
  source_policy_documents = [local.function_policies[each.key]]
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.fn[each.key].arn}:*"]
  }
}

resource "aws_iam_role_policy" "fn" {
  for_each = local.functions
  name     = "${var.name_prefix}-${each.key}-policy"
  role     = aws_iam_role.fn[each.key].id
  policy   = data.aws_iam_policy_document.logs[each.key].json
}

# ---------------------------------------------------------------------------
# Functions
# ---------------------------------------------------------------------------
resource "random_password" "access_key" {
  length  = 24
  special = false
}

resource "aws_ssm_parameter" "access_key" {
  name        = "/${var.name_prefix}/access-key"
  description = "Shared key for the POC 05 document UI"
  type        = "SecureString"
  value       = random_password.access_key.result
}

resource "aws_lambda_function" "fn" {
  for_each         = local.functions
  function_name    = "${var.name_prefix}-${each.key}"
  role             = aws_iam_role.fn[each.key].arn
  runtime          = "nodejs22.x"
  handler          = each.value.handler
  architectures    = ["arm64"]
  memory_size      = each.value.memory
  timeout          = each.value.timeout
  filename         = data.archive_file.code.output_path
  source_code_hash = data.archive_file.code.output_base64sha256

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.fn[each.key].name
  }

  environment {
    variables = merge(
      {
        BUCKET            = aws_s3_bucket.docs.bucket
        TABLE_NAME        = aws_dynamodb_table.documents.name
        STATE_MACHINE_ARN = local.state_machine_arn
        RECORD_TTL_DAYS   = tostring(var.record_ttl_days)
        PII_MIN_SCORE     = tostring(var.pii_min_score)
      },
      each.key == "api" ? { ACCESS_KEY = random_password.access_key.result } : {},
    )
  }

  depends_on = [aws_iam_role_policy.fn, aws_cloudwatch_log_group.fn]
}

# ---------------------------------------------------------------------------
# S3 upload -> start
# ---------------------------------------------------------------------------
resource "aws_lambda_permission" "s3_start" {
  statement_id   = "AllowS3Invoke"
  action         = "lambda:InvokeFunction"
  function_name  = aws_lambda_function.fn["start"].function_name
  principal      = "s3.amazonaws.com"
  source_arn     = aws_s3_bucket.docs.arn
  source_account = local.account_id
}

resource "aws_s3_bucket_notification" "docs" {
  bucket = aws_s3_bucket.docs.id

  lambda_function {
    lambda_function_arn = aws_lambda_function.fn["start"].arn
    events              = ["s3:ObjectCreated:*"]
    filter_prefix       = "incoming/"
  }

  depends_on = [aws_lambda_permission.s3_start]
}

# ---------------------------------------------------------------------------
# State machine
# ---------------------------------------------------------------------------
data "aws_iam_policy_document" "sfn_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["states.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_iam_role" "sfn" {
  name               = "${var.name_prefix}-pipeline-role"
  assume_role_policy = data.aws_iam_policy_document.sfn_assume.json
}

data "aws_iam_policy_document" "sfn" {
  statement {
    sid     = "InvokeSteps"
    actions = ["lambda:InvokeFunction"]
    resources = flatten([
      for k in ["extract", "validate", "mask"] : [
        aws_lambda_function.fn[k].arn,
        "${aws_lambda_function.fn[k].arn}:*",
      ]
    ])
  }
  statement {
    sid       = "FailedRecord"
    actions   = ["dynamodb:PutItem"]
    resources = [aws_dynamodb_table.documents.arn]
  }
}

resource "aws_iam_role_policy" "sfn" {
  name   = "${var.name_prefix}-pipeline-policy"
  role   = aws_iam_role.sfn.id
  policy = data.aws_iam_policy_document.sfn.json
}

locals {
  step_retry = [
    {
      ErrorEquals     = ["Lambda.ServiceException", "Lambda.AWSLambdaException", "Lambda.SdkClientException", "Lambda.TooManyRequestsException"]
      IntervalSeconds = 2
      MaxAttempts     = 3
      BackoffRate     = 2
    },
    {
      # Textract / Comprehend throttling surfaces as the function's error name.
      ErrorEquals     = ["ThrottlingException", "ProvisionedThroughputExceededException", "LimitExceededException", "TooManyRequestsException"]
      IntervalSeconds = 5
      MaxAttempts     = 4
      BackoffRate     = 2
      JitterStrategy  = "FULL"
    },
  ]
  step_catch = [{ ErrorEquals = ["States.ALL"], ResultPath = "$.error", Next = "RecordFailure" }]

  lambda_step = { for k in ["extract", "validate", "mask"] : k => {
    Type       = "Task"
    Resource   = "arn:aws:states:::lambda:invoke"
    Parameters = { FunctionName = aws_lambda_function.fn[k].arn, "Payload.$" = "$" }
    OutputPath = "$.Payload"
    Retry      = local.step_retry
    Catch      = local.step_catch
  } }

  definition = {
    Comment = "POC 05: Textract -> rules -> Comprehend PII masking -> DynamoDB. Steps pass S3 pointers, never document values."
    StartAt = "Extract"
    States = {
      Extract  = merge(local.lambda_step.extract, { Next = "Validate" })
      Validate = merge(local.lambda_step.validate, { Next = "Mask" })
      Mask     = merge(local.lambda_step.mask, { End = true })
      RecordFailure = {
        Type     = "Task"
        Resource = "arn:aws:states:::dynamodb:putItem"
        Parameters = {
          TableName = aws_dynamodb_table.documents.name
          Item = {
            doc_id      = { "S.$" = "$.docId" }
            doc_type    = { "S.$" = "$.docType" }
            status      = { S = "failed" }
            created_at  = { "S.$" = "$$.Execution.StartTime" }
            source_file = { "S.$" = "$.fileName" }
            source_key  = { "S.$" = "$.key" }
            error       = { "S.$" = "$.error.Error" }
            cause       = { "S.$" = "$.error.Cause" }
          }
        }
        ResultPath = null
        Next       = "Failed"
      }
      Failed = { Type = "Fail", Error = "DocumentFailed", Cause = "See the failed record in DynamoDB." }
    }
  }
}

resource "aws_sfn_state_machine" "pipeline" {
  name       = local.state_machine_name
  role_arn   = aws_iam_role.sfn.arn
  type       = "STANDARD"
  definition = jsonencode(local.definition)

  depends_on = [aws_iam_role_policy.sfn]
}

# ---------------------------------------------------------------------------
# UI / API (public function URL, shared key in the UI)
# ---------------------------------------------------------------------------
resource "aws_lambda_function_url" "api" {
  function_name      = aws_lambda_function.fn["api"].function_name
  authorization_type = "NONE"
}

resource "aws_lambda_permission" "public_url" {
  statement_id           = "PocFunctionUrlPublicAccess"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.fn["api"].function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "public_invoke" {
  statement_id             = "PocFunctionUrlInvokeViaUrl"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.fn["api"].function_name
  principal                = "*"
  invoked_via_function_url = true
}
