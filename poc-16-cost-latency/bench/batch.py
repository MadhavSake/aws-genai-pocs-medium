"""Bedrock batch inference: many prompts in one S3 file, results later, at a lower price than on-demand."""

import argparse
import json
import time

import boto3


def records(n: int = 100) -> list[dict]:
    """Fictional feedback to classify. Keep n at 100 or more: small jobs are refused (default quota, check yours)."""
    parts = ["the food in the canteen", "the new laptop", "the travel desk", "the on-call schedule", "the VPN"]
    moods = ["is excellent this month", "stopped working twice this week", "is fine", "made me lose half a day"]
    return [{"recordId": f"fb-{i:04d}", "modelInput": {
        "schemaVersion": "messages-v1",
        "messages": [{"role": "user", "content": [{"text": f"Sentiment of this feedback, one word (positive, negative, neutral): {parts[i % 5]} {moods[i % 4]}. Ticket {i}."}]}],
        "inferenceConfig": {"maxTokens": 5, "temperature": 0}}} for i in range(n)]


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("command", choices=["start", "status"])
    for a in ("region", "bucket", "role", "model", "prefix"):
        p.add_argument(f"--{a}", required=True)
    a = p.parse_args()
    br, s3 = boto3.client("bedrock", region_name=a.region), boto3.client("s3", region_name=a.region)
    if a.command == "start":
        body = "\n".join(json.dumps(r) for r in records())
        s3.put_object(Bucket=a.bucket, Key="in/feedback.jsonl", Body=body.encode())
        br.create_model_invocation_job(jobName=f"{a.prefix}-{int(time.time())}", roleArn=a.role, modelId=a.model,
                                       inputDataConfig={"s3InputDataConfig": {"s3Uri": f"s3://{a.bucket}/in/feedback.jsonl", "s3InputFormat": "JSONL"}},
                                       outputDataConfig={"s3OutputDataConfig": {"s3Uri": f"s3://{a.bucket}/out/"}})
        print("::notice title=Batch::submitted 100 records; run batch-status later")
        return
    jobs = br.list_model_invocation_jobs(nameContains=a.prefix, sortBy="CreationTime", sortOrder="Descending", maxResults=1)["invocationJobSummaries"]
    if not jobs:
        raise SystemExit("::error title=Batch::no job found, run batch-start first")
    print(f"::notice title=Batch::{jobs[0]['jobName']}: {jobs[0]['status']} {jobs[0].get('message', '')}")
    if jobs[0]["status"] == "Completed":
        for o in s3.list_objects_v2(Bucket=a.bucket, Prefix="out/").get("Contents", []):
            if o["Key"].endswith(".jsonl.out"):
                lines = s3.get_object(Bucket=a.bucket, Key=o["Key"])["Body"].read().decode().splitlines()
                ok = sum("modelOutput" in json.loads(x) for x in lines)
                print(f"::notice title=Batch output::{ok}/{len(lines)} records answered. First: {lines[0][:400]}")


if __name__ == "__main__":
    main()
