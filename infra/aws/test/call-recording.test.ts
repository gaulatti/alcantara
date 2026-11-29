import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { AlcantaraInfrastructureStack } from "../lib/alcantara-infrastructure-stack";

const rendered = Template.fromStack(
  new AlcantaraInfrastructureStack(new App(), "AlcantaraInfrastructureStack", {
    config: {
      hostedZoneId: "Z00000000000000000000",
      mediaBucketName: "example-alcantara-assets",
      serviceHostIp: "203.0.113.10",
      serviceHostRoleArn: "arn:aws:iam::123456789012:role/macondo-service-host",
    },
    env: { account: "123456789012", region: "us-east-1" },
  }),
);

test("keeps call recordings private, retained and expiring", () => {
  rendered.hasResource("AWS::S3::Bucket", {
    DeletionPolicy: "Retain",
    Properties: Match.objectLike({
      BucketName: "alcantara-call-recordings-123456789012",
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      LifecycleConfiguration: {
        Rules: [
          Match.objectLike({
            ExpirationInDays: 90,
            Transitions: [{ StorageClass: "GLACIER_IR", TransitionInDays: 30 }],
            AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
          }),
        ],
      },
    }),
  });
  rendered.hasResourceProperties("AWS::S3::BucketPolicy", {
    PolicyDocument: Match.objectLike({
      Statement: [
        Match.objectLike({
          Effect: "Deny",
          Condition: { Bool: { "aws:SecureTransport": "false" } },
        }),
      ],
    }),
  });
});

test("encrypts call recordings at rest", () => {
  rendered.hasResourceProperties("AWS::S3::Bucket", {
    BucketName: "alcantara-call-recordings-123456789012",
    BucketEncryption: {
      ServerSideEncryptionConfiguration: [
        { ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } },
      ],
    },
  });
});

test("lets Egress only add objects under calls/", () => {
  const writers = Object.values(
    rendered.findResources("AWS::IAM::Policy"),
  ).filter((policy) =>
    JSON.stringify(policy.Properties.Users ?? []).includes("CallEgressUser"),
  );
  expect(writers).toHaveLength(1);
  const [statement, ...others] =
    writers[0].Properties.PolicyDocument.Statement;
  expect(others).toHaveLength(0);
  expect(statement.Action).toEqual([
    "s3:PutObject",
    "s3:AbortMultipartUpload",
  ]);
  expect(JSON.stringify(statement.Resource)).toContain("/calls/*");
  rendered.resourceCountIs("AWS::IAM::AccessKey", 1);
});

test("hands the writer's key over in a secret, never in an output", () => {
  rendered.hasResourceProperties("AWS::SecretsManager::Secret", {
    Name: "alcantara/call-recording/egress",
  });
  expect(JSON.stringify(rendered.toJSON().Outputs)).not.toContain(
    "SecretAccessKey",
  );
});
