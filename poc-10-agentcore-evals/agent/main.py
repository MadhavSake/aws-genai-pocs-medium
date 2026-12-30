"""AgentCore Runtime entry point (direct code deployment)."""

import logging
import os

import boto3
from bedrock_agentcore.runtime import BedrockAgentCoreApp

import telemetry
from team import Deps, handle

logging.basicConfig(level=logging.INFO, format="%(message)s")
telemetry.setup()

REGION = os.environ.get("AWS_REGION", "ap-south-1")
GATEWAY_URL = os.environ.get("GATEWAY_URL")
KNOWLEDGE_BASE_ID = os.environ.get("KNOWLEDGE_BASE_ID")
NUMBER_OF_RESULTS = int(os.environ.get("NUMBER_OF_RESULTS", "4"))
MAX_TOKENS = int(os.environ.get("MAX_TOKENS", "800"))
IS_NOVA = os.environ.get("MODEL_FAMILY", "nova") == "nova"
PROFILES = {
    "supervisor": os.environ.get("PROFILE_SUPERVISOR"),
    "leave_agent": os.environ.get("PROFILE_LEAVE_AGENT"),
    "policy_agent": os.environ.get("PROFILE_POLICY_AGENT"),
}

app = BedrockAgentCoreApp()
_kb = boto3.client("bedrock-agent-runtime", region_name=REGION)
_mcp = {"client": None, "tools": None}


def model(agent: str):
    from strands.models import BedrockModel

    # Greedy decoding: Nova's tool calls are only reliable at temperature 0 / topK 1 (learned in POC 04).
    kwargs = {"additional_request_fields": {"inferenceConfig": {"topK": 1}}} if IS_NOVA else {}
    return BedrockModel(model_id=PROFILES[agent], region_name=REGION, temperature=0.0, max_tokens=MAX_TOKENS, **kwargs)


def gateway_tools():
    """MCP tools from AgentCore Gateway, signed with this runtime's IAM role (SigV4)."""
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
    res = _kb.retrieve(
        knowledgeBaseId=KNOWLEDGE_BASE_ID,
        retrievalQuery={"text": query},
        retrievalConfiguration={"vectorSearchConfiguration": {"numberOfResults": NUMBER_OF_RESULTS}},
    )
    return res.get("retrievalResults", [])


DEPS = Deps(model=model, gateway_tools=gateway_tools, retrieve=retrieve)


@app.entrypoint
def invoke(payload, context):
    telemetry.reset()
    return handle(payload or {}, context.session_id, DEPS, telemetry.collect)


if __name__ == "__main__":
    app.run()
