import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  SecretValue,
  Stack,
} from "aws-cdk-lib";
import { AccessKey, PolicyStatement, User } from "aws-cdk-lib/aws-iam";
import {
  BlockPublicAccess,
  Bucket,
  BucketEncryption,
  ObjectOwnership,
  StorageClass,
} from "aws-cdk-lib/aws-s3";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import { Construct } from "constructs";

/** The object prefix the backend writes recordings under; the writer's grant covers nothing else. */
export const CALL_RECORDING_PREFIX = "calls/";
/** infra/helix/egress-up.sh reads the writer's key from this secret. */
export const CALL_EGRESS_SECRET_NAME = "alcantara/call-recording/egress";

/**
 * gaulatti/alcantara#897: where LiveKit Egress on Helix puts call recordings.
 * Helix has no instance role, so it writes with an access key of a user that can
 * only add objects: it cannot read, list or delete recordings.
 */
export const createCallRecordingStorage = (scope: Construct): void => {
  const stack = Stack.of(scope);
  const bucket = new Bucket(scope, "CallRecordings", {
    bucketName: `alcantara-call-recordings-${stack.account}`,
    blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
    encryption: BucketEncryption.S3_MANAGED,
    enforceSSL: true,
    objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
    removalPolicy: RemovalPolicy.RETAIN,
    lifecycleRules: [
      {
        id: "call-recording-retention",
        transitions: [
          {
            storageClass: StorageClass.GLACIER_INSTANT_RETRIEVAL,
            transitionAfter: Duration.days(30),
          },
        ],
        expiration: Duration.days(90),
        abortIncompleteMultipartUploadAfter: Duration.days(1),
      },
    ],
  });

  const writer = new User(scope, "CallEgressUser", {
    userName: "alcantara-call-egress",
  });
  writer.addToPolicy(
    new PolicyStatement({
      actions: ["s3:PutObject", "s3:AbortMultipartUpload"],
      resources: [bucket.arnForObjects(`${CALL_RECORDING_PREFIX}*`)],
    }),
  );

  const key = new AccessKey(scope, "CallEgressAccessKey", { user: writer });
  new Secret(scope, "CallEgressSecret", {
    secretName: CALL_EGRESS_SECRET_NAME,
    description: "S3 writer for LiveKit Egress on Helix (call recordings)",
    secretObjectValue: {
      accessKeyId: SecretValue.unsafePlainText(key.accessKeyId),
      secretAccessKey: key.secretAccessKey,
      bucket: SecretValue.unsafePlainText(bucket.bucketName),
      region: SecretValue.unsafePlainText(stack.region),
    },
  });
  new CfnOutput(scope, "CallRecordingBucketName", { value: bucket.bucketName });
};
