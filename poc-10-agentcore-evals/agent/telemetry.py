"""Traces without CloudWatch Transaction Search.

Transaction Search is one switch for the whole account and Region, so this POC does
not touch it. The agent records its own OpenTelemetry spans in memory and returns them,
in the format AgentCore Evaluations reads, only when the caller asks (payload "trace").
"""

from opentelemetry import trace
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

SERVICE_NAME = "genai-poc010-hr-team"
_exporter = InMemorySpanExporter()


def setup() -> None:
    """Call once, before the first agent is created."""
    provider = TracerProvider(resource=Resource.create({"service.name": SERVICE_NAME}))
    provider.add_span_processor(SimpleSpanProcessor(_exporter))
    trace.set_tracer_provider(provider)


def reset() -> None:
    _exporter.clear()


def collect() -> list[dict]:
    """Spans of this invocation as ADOT documents, then forget them."""
    from bedrock_agentcore.evaluation.span_to_adot_serializer import convert_strands_to_adot

    spans = _exporter.get_finished_spans()
    _exporter.clear()
    # Spans are recorded when they END, so a nested agent's tool comes before the tool that called it.
    # The trajectory evaluator reads them in list order: sort by start time to get the real order.
    return convert_strands_to_adot(sorted(spans, key=lambda s: s.start_time))
