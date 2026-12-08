# Lambdas, IAM, bucket notifications and the UI/API function URL.
# All three functions share one zip; each has its own role with only the
# access it needs. Transcribe, Polly and Bedrock are called by the Lambda roles
# at runtime, so the deploy role needs no extra permissions for them.

locals {
  functions = {
    process = { handler = "process.handler", timeout = 30, memory = 256 }
    respond = { handler = "respond.handler", timeout = 60, memory = 512 }
    api     = { handler = "api.handler", timeout = 60, memory = 512 }
  }

  lambda_files = fileset("${path.module}/../app/lambda", "*.mjs")

  model_arns = [
    "arn:aws:bedrock:${local.region}:${local.account_id}:inference-profile/${var.model_id}",
    "arn:aws:bedrock:*::foundation-model/${var.foundation_model_id}",
  ]
  hr_items = [aws_dynamodb_table.hr.arn]
}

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

# process: start a Transcribe job. Transcribe reads the recording and writes
# the transcript with the caller's permissions.
data "aws_iam_policy_document" "process" {
  statement {
    sid       = "ReadRecording"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.voice.arn}/incoming/*"]
  }
  statement {
    sid       = "WriteTranscript"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.voice.arn}/transcripts/*"]
  }
  statement {
    sid       = "Transcribe"
    actions   = ["transcribe:StartTranscriptionJob"]
    resources = ["*"]
  }
  statement {
    sid       = "Status"
    actions   = ["dynamodb:GetItem", "dynamodb:UpdateItem"]
    resources = local.hr_items
  }
}

# respond: transcript -> Nova -> rules -> Polly; then clean up.
data "aws_iam_policy_document" "respond" {
  statement {
    sid       = "Transcript"
    actions   = ["s3:GetObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.voice.arn}/transcripts/*"]
  }
  statement {
    sid       = "DeleteRecording"
    actions   = ["s3:DeleteObject"]
    resources = ["${aws_s3_bucket.voice.arn}/incoming/*"]
  }
  statement {
    sid       = "Reply"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.voice.arn}/results/*"]
  }
  statement {
    sid       = "TranscribeJob"
    actions   = ["transcribe:GetTranscriptionJob", "transcribe:DeleteTranscriptionJob"]
    resources = ["arn:aws:transcribe:${local.region}:${local.account_id}:transcription-job/${var.name_prefix}-*"]
  }
  statement {
    sid       = "Polly"
    actions   = ["polly:SynthesizeSpeech"]
    resources = ["*"]
  }
  statement {
    sid       = "Model"
    actions   = ["bedrock:InvokeModel"]
    resources = local.model_arns
  }
  statement {
    sid       = "HrRead"
    actions   = ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:UpdateItem"]
    resources = local.hr_items
  }
}

# api: UI, upload, status, confirm (applies leave), sample audio, typed questions.
data "aws_iam_policy_document" "api" {
  statement {
    sid       = "Upload"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.voice.arn}/incoming/*"]
  }
  statement {
    sid       = "Reply"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${aws_s3_bucket.voice.arn}/results/*"]
  }
  statement {
    sid       = "TranscribeStatus"
    actions   = ["transcribe:GetTranscriptionJob"]
    resources = ["arn:aws:transcribe:${local.region}:${local.account_id}:transcription-job/${var.name_prefix}-*"]
  }
  statement {
    sid       = "Polly"
    actions   = ["polly:SynthesizeSpeech"]
    resources = ["*"]
  }
  statement {
    sid       = "Model"
    actions   = ["bedrock:InvokeModel"]
    resources = local.model_arns
  }
  statement {
    sid       = "Hr"
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query"]
    resources = local.hr_items
  }
}

locals {
  function_policies = {
    process = data.aws_iam_policy_document.process.json
    respond = data.aws_iam_policy_document.respond.json
    api     = data.aws_iam_policy_document.api.json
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
        BUCKET          = aws_s3_bucket.voice.bucket
        HR_TABLE        = aws_dynamodb_table.hr.name
        NAME_PREFIX     = var.name_prefix
        MODEL_ID        = var.model_id
        POLLY_VOICE     = var.polly_voice
        RECORD_TTL_DAYS = tostring(var.record_ttl_days)
        DEMO_EMPLOYEES  = join(",", keys(var.demo_employees))
      },
      each.key == "api" ? { ACCESS_KEY = random_password.access_key.result } : {},
    )
  }

  depends_on = [aws_iam_role_policy.fn, aws_cloudwatch_log_group.fn]
}

# ---------------------------------------------------------------------------
# Bucket notifications: recording -> process, transcript -> respond
# (S3 -> Lambda directly; the deploy role has no EventBridge permissions)
# ---------------------------------------------------------------------------
resource "aws_lambda_permission" "s3" {
  for_each       = toset(["process", "respond"])
  statement_id   = "AllowS3Invoke"
  action         = "lambda:InvokeFunction"
  function_name  = aws_lambda_function.fn[each.key].function_name
  principal      = "s3.amazonaws.com"
  source_arn     = aws_s3_bucket.voice.arn
  source_account = local.account_id
}

resource "aws_s3_bucket_notification" "voice" {
  bucket = aws_s3_bucket.voice.id

  lambda_function {
    lambda_function_arn = aws_lambda_function.fn["process"].arn
    events              = ["s3:ObjectCreated:*"]
    filter_prefix       = "incoming/"
  }

  # Transcribe also writes a .write_access_check_file.temp; the suffix skips it.
  lambda_function {
    lambda_function_arn = aws_lambda_function.fn["respond"].arn
    events              = ["s3:ObjectCreated:*"]
    filter_prefix       = "transcripts/"
    filter_suffix       = ".json"
  }

  depends_on = [aws_lambda_permission.s3]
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
