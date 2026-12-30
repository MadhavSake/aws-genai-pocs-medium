// Question/answer history in DynamoDB. Credentials come from EKS Pod Identity.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";

export function dynamoStore(tableName, region) {
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }), {
    marshallOptions: { removeUndefinedValues: true },
  });
  return {
    async put(item) {
      await doc.send(new PutCommand({ TableName: tableName, Item: item }));
    },
    // Small demo table, so a Scan is fine; newest first.
    async list(limit) {
      const out = await doc.send(new ScanCommand({ TableName: tableName, Limit: 200 }));
      return (out.Items || [])
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
        .slice(0, limit);
    },
  };
}
