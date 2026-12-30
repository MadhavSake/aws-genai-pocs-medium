# Observability: Bedrock invocation logging, metric filters, dashboard, alarms.

# ---------------------------------------------------------------------------
# Bedrock model invocation logging
#
# ACCOUNT-LEVEL SETTING (one per Region). While this stack exists, every
# Bedrock call in this account and Region is logged to the group below, not
# only this POC's calls. The workflow refuses to apply when another logging
# configuration already exists, and `destroy` deletes the setting again.
# ---------------------------------------------------------------------------
resource "aws_cloudwatch_log_group" "invocations" {
  name              = "/aws/bedrock/${var.name_prefix}-invocations"
  retention_in_days = var.log_retention_days
}

data "aws_iam_policy_document" "bedrock_logging_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["bedrock.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:bedrock:${local.region}:${local.account_id}:*"]
    }
  }
}

resource "aws_iam_role" "bedrock_logging" {
  name               = "${var.name_prefix}-bedrock-logging"
  assume_role_policy = data.aws_iam_policy_document.bedrock_logging_assume.json
}

resource "aws_iam_role_policy" "bedrock_logging" {
  name = "${var.name_prefix}-bedrock-logging"
  role = aws_iam_role.bedrock_logging.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.invocations.arn}:*"
    }]
  })
}

resource "aws_bedrock_model_invocation_logging_configuration" "this" {
  logging_config {
    text_data_delivery_enabled      = true
    image_data_delivery_enabled     = false
    embedding_data_delivery_enabled = false
    video_data_delivery_enabled     = false

    cloudwatch_config {
      log_group_name = aws_cloudwatch_log_group.invocations.name
      role_arn       = aws_iam_role.bedrock_logging.arn
    }
  }

  depends_on = [aws_iam_role_policy.bedrock_logging]
}

# ---------------------------------------------------------------------------
# Metric filters: token counts from every invocation log record, per model.
# This covers calls whose API returns no usage (RetrieveAndGenerate).
# ---------------------------------------------------------------------------
resource "aws_cloudwatch_log_metric_filter" "input_tokens" {
  name           = "${var.name_prefix}-input-tokens"
  log_group_name = aws_cloudwatch_log_group.invocations.name
  pattern        = "{ $.input.inputTokenCount >= 0 }"

  metric_transformation {
    namespace  = "${local.metrics_ns}/Invocations"
    name       = "InputTokens"
    value      = "$.input.inputTokenCount"
    unit       = "Count"
    dimensions = { ModelId = "$.modelId" }
  }
}

resource "aws_cloudwatch_log_metric_filter" "output_tokens" {
  name           = "${var.name_prefix}-output-tokens"
  log_group_name = aws_cloudwatch_log_group.invocations.name
  pattern        = "{ $.output.outputTokenCount >= 0 }"

  metric_transformation {
    namespace  = "${local.metrics_ns}/Invocations"
    name       = "OutputTokens"
    value      = "$.output.outputTokenCount"
    unit       = "Count"
    dimensions = { ModelId = "$.modelId" }
  }
}

# ---------------------------------------------------------------------------
# Alarms (no actions: this POC shows the state in the console; production
# would send them to SNS / chat / on-call)
# ---------------------------------------------------------------------------
locals {
  modes = ["managed", "custom", "retrieve"]
}

resource "aws_cloudwatch_metric_alarm" "rag_errors" {
  alarm_name          = "${var.name_prefix}-rag-errors"
  alarm_description   = "POC 09: the RAG API returned errors (any mode) in the last 5 minutes."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "total"
    expression  = "FILL(m0, 0) + FILL(m1, 0) + FILL(m2, 0)"
    label       = "RAG errors"
    return_data = true
  }

  dynamic "metric_query" {
    for_each = local.modes
    content {
      id = "m${metric_query.key}"
      metric {
        namespace   = local.metrics_ns
        metric_name = "Errors"
        period      = 300
        stat        = "Sum"
        dimensions  = { Service = "rag-ask", Mode = metric_query.value }
      }
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "cost" {
  alarm_name          = "${var.name_prefix}-cost-per-hour"
  alarm_description   = "POC 09: estimated model cost (custom answers + evaluation judge) above ${var.cost_alarm_usd_per_hour} USD in one hour."
  comparison_operator = "GreaterThanThreshold"
  threshold           = var.cost_alarm_usd_per_hour
  evaluation_periods  = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "total"
    expression  = "FILL(rag, 0) + FILL(judge, 0)"
    label       = "Estimated USD per hour"
    return_data = true
  }
  metric_query {
    id = "rag"
    metric {
      namespace   = local.metrics_ns
      metric_name = "CostUSD"
      period      = 3600
      stat        = "Sum"
      dimensions  = { Service = "rag-ask", Mode = "custom" }
    }
  }
  metric_query {
    id = "judge"
    metric {
      namespace   = local.metrics_ns
      metric_name = "JudgeCostUSD"
      period      = 3600
      stat        = "Sum"
      dimensions  = { Service = "eval", Mode = "custom" }
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "eval_quality" {
  alarm_name          = "${var.name_prefix}-eval-pass-rate"
  alarm_description   = "POC 09: custom-mode evaluation pass rate below ${var.eval_pass_rate_alarm}. A prompt, model or data change made answers worse."
  namespace           = local.metrics_ns
  metric_name         = "EvalPassRate"
  dimensions          = { Service = "eval", Mode = "custom" }
  statistic           = "Minimum"
  period              = 3600
  evaluation_periods  = 1
  comparison_operator = "LessThanThreshold"
  threshold           = var.eval_pass_rate_alarm
  treat_missing_data  = "notBreaching"
}

# ---------------------------------------------------------------------------
# Dashboard
# ---------------------------------------------------------------------------
locals {
  ns = local.metrics_ns

  mode_metrics = { for name in ["Requests", "Errors"] : name => [
    for m in local.modes : [local.ns, name, "Service", "rag-ask", "Mode", m, { stat = "Sum", label = "${m} ${lower(name)}" }]
  ] }

  inv_log = aws_cloudwatch_log_group.invocations.name

  dashboard_widgets = [
    {
      type       = "text", x = 0, y = 0, width = 24, height = 2
      properties = { markdown = "## POC 09 – watching the POC 02 RAG app\nApp metrics come from EMF lines in the Lambda logs (`${local.ns}`). Bedrock metrics come from `AWS/Bedrock`. Token counts per model come from the **model invocation log** `${local.inv_log}` (account setting, on only while this stack exists). Costs are **estimates** from token counts × configured prices." }
    },
    {
      type = "metric", x = 0, y = 2, width = 8, height = 6
      properties = {
        title   = "RAG requests and errors by mode", region = local.region, view = "timeSeries", stacked = false, period = 300
        metrics = concat(local.mode_metrics["Requests"], local.mode_metrics["Errors"])
      }
    },
    {
      type = "metric", x = 8, y = 2, width = 8, height = 6
      properties = {
        title   = "RAG latency p90 (ms) by mode", region = local.region, view = "timeSeries", period = 300
        metrics = [for m in local.modes : [local.ns, "LatencyMs", "Service", "rag-ask", "Mode", m, { stat = "p90", label = "${m} p90" }]]
      }
    },
    {
      type = "metric", x = 16, y = 2, width = 8, height = 6
      properties = {
        title = "Estimated cost (USD)", region = local.region, view = "singleValue", period = 86400, setPeriodToTimeRange = true
        metrics = [
          [local.ns, "CostUSD", "Service", "rag-ask", "Mode", "custom", { stat = "Sum", label = "RAG answers (custom)" }],
          [local.ns, "JudgeCostUSD", "Service", "eval", "Mode", "custom", { stat = "Sum", label = "Judge (custom run)" }],
          [local.ns, "JudgeCostUSD", "Service", "eval", "Mode", "managed", { stat = "Sum", label = "Judge (managed run)" }],
        ]
      }
    },
    {
      type = "metric", x = 0, y = 8, width = 8, height = 6
      properties = {
        title   = "Bedrock invocations by model / profile", region = local.region, view = "timeSeries", period = 300
        metrics = [[{ expression = "SEARCH('{AWS/Bedrock,ModelId} MetricName=\"Invocations\"', 'Sum', 300)", id = "inv", label = "" }]]
      }
    },
    {
      type = "metric", x = 8, y = 8, width = 8, height = 6
      properties = {
        title = "Bedrock tokens by model / profile", region = local.region, view = "timeSeries", period = 300
        metrics = [
          [{ expression = "SEARCH('{AWS/Bedrock,ModelId} MetricName=\"InputTokenCount\"', 'Sum', 300)", id = "tin", label = "in" }],
          [{ expression = "SEARCH('{AWS/Bedrock,ModelId} MetricName=\"OutputTokenCount\"', 'Sum', 300)", id = "tout", label = "out" }],
        ]
      }
    },
    {
      type = "metric", x = 16, y = 8, width = 8, height = 6
      properties = {
        title = "Bedrock latency p90 (ms) and errors / throttles", region = local.region, view = "timeSeries", period = 300
        metrics = [
          [{ expression = "SEARCH('{AWS/Bedrock,ModelId} MetricName=\"InvocationLatency\"', 'p90', 300)", id = "lat", label = "latency p90" }],
          [{ expression = "SEARCH('{AWS/Bedrock,ModelId} MetricName=\"InvocationThrottles\" OR MetricName=\"InvocationServerErrors\" OR MetricName=\"InvocationClientErrors\"', 'Sum', 300)", id = "err", label = "", yAxis = "right" }],
        ]
      }
    },
    {
      type = "metric", x = 0, y = 14, width = 12, height = 6
      properties = {
        title = "Tokens from the invocation log (all callers, incl. managed RAG)", region = local.region, view = "bar", period = 3600, setPeriodToTimeRange = true
        metrics = [
          [{ expression = "SEARCH('{${local.ns}/Invocations,ModelId} MetricName=\"InputTokens\"', 'Sum', 3600)", id = "lin", label = "in" }],
          [{ expression = "SEARCH('{${local.ns}/Invocations,ModelId} MetricName=\"OutputTokens\"', 'Sum', 3600)", id = "lout", label = "out" }],
        ]
      }
    },
    {
      type = "metric", x = 12, y = 14, width = 12, height = 6
      properties = {
        title = "Evaluation scores (LLM-as-judge)", region = local.region, view = "timeSeries", period = 3600
        # setproduct, not flatten: flatten would also flatten each metric array.
        metrics = [for p in setproduct(["custom", "managed"], ["EvalPassRate", "EvalCorrectness", "EvalFaithfulness"]) :
          [local.ns, p[1], "Service", "eval", "Mode", p[0], { stat = "Average", label = "${p[0]} ${p[1]}", yAxis = p[1] == "EvalPassRate" ? "left" : "right" }]
        ]
      }
    },
    {
      type = "log", x = 0, y = 20, width = 12, height = 7
      properties = {
        title  = "Invocation log: tokens and calls per model and feature"
        region = local.region
        view   = "table"
        query  = "SOURCE '${local.inv_log}' | stats count(*) as calls, sum(input.inputTokenCount) as input_tokens, sum(output.outputTokenCount) as output_tokens by modelId, operation, requestMetadata.feature | sort input_tokens desc"
      }
    },
    {
      type = "log", x = 12, y = 20, width = 12, height = 7
      properties = {
        title  = "Last RAG requests (EMF lines)"
        region = local.region
        view   = "table"
        query  = "SOURCE '${aws_cloudwatch_log_group.ask.name}' | filter msg = 'rag_request' | fields @timestamp, Mode, LatencyMs, InputTokens, OutputTokens, CostUSD, Errors, traceId | sort @timestamp desc | limit 20"
      }
    },
    {
      type = "alarm", x = 0, y = 27, width = 24, height = 2
      properties = {
        title  = "Alarms"
        alarms = [aws_cloudwatch_metric_alarm.rag_errors.arn, aws_cloudwatch_metric_alarm.cost.arn, aws_cloudwatch_metric_alarm.eval_quality.arn]
      }
    },
  ]
}

resource "aws_cloudwatch_dashboard" "this" {
  dashboard_name = var.name_prefix
  dashboard_body = jsonencode({ widgets = local.dashboard_widgets })
}
