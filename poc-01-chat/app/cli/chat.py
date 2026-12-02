"""
POC 01 (step 0): local multi-turn chatbot using the Amazon Bedrock Converse API (streaming).
No infrastructure needed; uses your local AWS credentials.

Run:
  pip install boto3
  export AWS_REGION=ap-south-1
  export BEDROCK_MODEL_ID=apac.amazon.nova-micro-v1:0   # optional, this is the default
  python chat.py
"""
import os

import boto3
from botocore.exceptions import ClientError

REGION = os.getenv("AWS_REGION", "ap-south-1")
MODEL_ID = os.getenv("BEDROCK_MODEL_ID", "apac.amazon.nova-micro-v1:0")
SYSTEM_PROMPT = [{"text": "You are a helpful assistant. Answer clearly and concisely."}]
MAX_TURNS = 10  # keep history bounded so token cost doesn't grow forever

client = boto3.client("bedrock-runtime", region_name=REGION)


def trim(history):
    """Keep only the last MAX_TURNS user+assistant pairs; must start with a user turn."""
    return history[-MAX_TURNS * 2:]


def chat():
    messages = []
    total_in = total_out = 0
    print(f"Bedrock chat | model={MODEL_ID} | region={REGION}")
    print("Type 'exit' to quit, 'reset' to clear history.\n")

    while True:
        user = input("You: ").strip()
        if not user:
            continue
        if user.lower() in ("exit", "quit"):
            break
        if user.lower() == "reset":
            messages = []
            print("(history cleared)\n")
            continue

        # Trim complete pairs first, so the history always starts with a user turn.
        messages = trim(messages)
        messages.append({"role": "user", "content": [{"text": user}]})

        try:
            resp = client.converse_stream(
                modelId=MODEL_ID,
                messages=messages,
                system=SYSTEM_PROMPT,
                inferenceConfig={"maxTokens": 1024},
            )
        except ClientError as e:
            print(f"\n[error] {e.response['Error']['Code']}: {e.response['Error']['Message']}\n")
            messages.pop()  # drop the failed user turn
            continue

        reply = ""
        usage = {}
        print("Bot: ", end="", flush=True)
        for event in resp["stream"]:
            if "contentBlockDelta" in event:
                text = event["contentBlockDelta"]["delta"].get("text", "")
                print(text, end="", flush=True)
                reply += text
            elif "metadata" in event:
                usage = event["metadata"].get("usage", {})

        in_t, out_t = usage.get("inputTokens", 0), usage.get("outputTokens", 0)
        total_in += in_t
        total_out += out_t
        print(f"\n  [tokens: in={in_t} out={out_t} | session in={total_in} out={total_out}]\n")

        messages.append({"role": "assistant", "content": [{"text": reply}]})


if __name__ == "__main__":
    chat()
