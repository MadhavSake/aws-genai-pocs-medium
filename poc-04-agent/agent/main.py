"""AgentCore Runtime entry point (direct code deployment: this file is the zip's entry_point)."""

import logging
import os

import boto3
from bedrock_agentcore.runtime import BedrockAgentCoreApp

from hr_agent import Deps, handle

logging.basicConfig(level=logging.INFO, format="%(message)s")

REGION = os.environ.get("AWS_REGION", "ap-south-1")
MODEL_ID = os.environ.get("MODEL_ID", "apac.amazon.nova-lite-v1:0")
GATEWAY_URL = os.environ.get("GATEWAY_URL")
KNOWLEDGE_BASE_ID = os.environ.get("KNOWLEDGE_BASE_ID")
MEMORY_ID = os.environ.get("MEMORY_ID")
NUMBER_OF_RESULTS = int(os.environ.get("NUMBER_OF_RESULTS", "4"))
MAX_TOKENS = int(os.environ.get("MAX_TOKENS", "1024"))

app = BedrockAgentCoreApp()
_kb = boto3.client("bedrock-agent-runtime", region_name=REGION)
_mcp = {"client": None, "tools": None}


def model():
    from strands.models import BedrockModel

    # Greedy decoding for tool use. With temperature 0.2 Nova Lite failed every tool call with
    # "Model produced invalid sequence as part of ToolUse" (ap-south-1, 2026-11-30); AWS's Nova
    # tool-use guidance is temperature 0 and topK 1. topK is Nova-specific, so it goes in
    # additionalModelRequestFields and is only sent to Nova models.
    kwargs = {"additional_request_fields": {"inferenceConfig": {"topK": 1}}} if "nova" in MODEL_ID else {}
    return BedrockModel(model_id=MODEL_ID, region_name=REGION, temperature=0.0, max_tokens=MAX_TOKENS, **kwargs)


def gateway_tools():
    """MCP tools from AgentCore Gateway, signed with this runtime's IAM role (SigV4)."""
    if not GATEWAY_URL:
        return []
    if _mcp["client"] is None:
        from mcp_proxy_for_aws.client import aws_iam_streamablehttp_client
        from strands.tools.mcp import MCPClient

        client = MCPClient(
            lambda: aws_iam_streamablehttp_client(endpoint=GATEWAY_URL, aws_service="bedrock-agentcore", aws_region=REGION)
        )
        client.start()
        _mcp["client"], _mcp["tools"] = client, client.list_tools_sync()
    return _mcp["tools"]


def retrieve(query: str):
    if not KNOWLEDGE_BASE_ID:
        return []
    res = _kb.retrieve(
        knowledgeBaseId=KNOWLEDGE_BASE_ID,
        retrievalQuery={"text": query},
        retrievalConfiguration={"vectorSearchConfiguration": {"numberOfResults": NUMBER_OF_RESULTS}},
    )
    return res.get("retrievalResults", [])


def session_manager(session_id: str, employee_id: str):
    if not MEMORY_ID:
        return None
    from bedrock_agentcore.memory.integrations.strands.config import AgentCoreMemoryConfig
    from bedrock_agentcore.memory.integrations.strands.session_manager import AgentCoreMemorySessionManager

    return AgentCoreMemorySessionManager(
        AgentCoreMemoryConfig(memory_id=MEMORY_ID, session_id=session_id, actor_id=employee_id),
        region_name=REGION,
    )


DEPS = Deps(model=model, gateway_tools=gateway_tools, retrieve=retrieve, session_manager=session_manager)


@app.entrypoint
def invoke(payload, context):
    return handle(payload or {}, context.session_id, DEPS)


if __name__ == "__main__":
    app.run()
