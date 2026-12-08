// Small S3 helpers shared by the pipeline Lambdas.
import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

export const s3 = new S3Client({});

export const DOC_TYPES = ["invoice", "pan", "id", "other"];

export const resultKey = (docId, name) => `results/${docId}/${name}`;

export async function putJson(bucket, key, data) {
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: JSON.stringify(data),
    ContentType: "application/json",
  }));
  return key;
}

export async function getJson(bucket, key) {
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return JSON.parse(await res.Body.transformToString());
}

// Structured log line; never pass document values here.
export const log = (msg, extra = {}) => console.log(JSON.stringify({ msg, ...extra }));
