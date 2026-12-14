import * as path from 'path';
import { Stack, StackProps, Duration } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import type { TasklisterBackendStack } from './backend-stack';

export interface McpStackProps extends StackProps {
  backend: TasklisterBackendStack;
  hostedZoneId: string;
  zoneName: string;
  /** e.g. mcp.<site domain> */
  mcpDomain: string;
}

/**
 * The MCP connector (any MCP client): a stateless MCP server (one Lambda) behind an HTTP API at its own domain.
 * It acts as the signed-in person: the access token is checked in the Lambda, and the same handlers
 * as the app run with that person's role and memberships.
 */
export class TasklisterMcpStack extends Stack {
  constructor(scope: Construct, id: string, props: McpStackProps) {
    super(scope, id, props);
    const { backend, mcpDomain } = props;
    if (!backend.mcpClient || !backend.authBaseUrl) throw new Error('The backend stack has no connector sign-in: is SITE_DOMAIN set?');
    const t = backend.tables;

    // Signs client ids, consent requests and sign-in state. Generated here, never in the code or the template.
    // Replacing it (rotation) signs out nobody; it only makes every registered app register again.
    const signingSecret = new secretsmanager.Secret(this, 'McpSigningSecret', {
      description: 'Signs the MCP server\'s client ids, consent requests and sign-in state',
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
    });

    const fn = new NodejsFunction(this, 'McpFn', {
      entry: path.join(__dirname, '../lambda/mcp/index.ts'),
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: Duration.seconds(25),
      memorySize: 512,
      environment: {
        USERS_TABLE: t.users.tableName,
        FOLDERS_TABLE: t.folders.tableName,
        LISTS_TABLE: t.lists.tableName,
        MEMBERS_TABLE: t.members.tableName,
        ITEMS_TABLE: t.items.tableName,
        ATTACHMENTS_BUCKET: backend.attachmentsBucket.bucketName,
        USER_POOL_ID: backend.userPool.userPoolId,
        MCP_CLIENT_ID: backend.mcpClient.userPoolClientId,
        COGNITO_BASE: backend.authBaseUrl,
        MCP_BASE: `https://${mcpDomain}`,
        SIGNING_SECRET_ARN: signingSecret.secretArn,
      },
    });
    for (const table of [t.users, t.folders, t.lists, t.members, t.items]) table.grantReadWriteData(fn);
    backend.attachmentsBucket.grantReadWrite(fn); // add files, and read them to hand over text and sign download links
    signingSecret.grantRead(fn);
    // To read the account behind a token (the access token has no e-mail address) and see if it is still enabled.
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['cognito-idp:AdminGetUser'], resources: [backend.userPool.userPoolArn] }));

    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', { hostedZoneId: props.hostedZoneId, zoneName: props.zoneName });
    const certificate = new acm.Certificate(this, 'McpCertificate', {
      domainName: mcpDomain,
      validation: acm.CertificateValidation.fromDns(zone),
    });
    const domainName = new apigwv2.DomainName(this, 'McpDomain', { domainName: mcpDomain, certificate });

    const api = new apigwv2.HttpApi(this, 'McpApi', {
      apiName: 'tasklister-mcp',
      // Only the real domain: no second, unprotected address.
      disableExecuteApiEndpoint: true,
      defaultDomainMapping: { domainName },
    });
    const integration = new HttpLambdaIntegration('McpIntegration', fn);
    api.addRoutes({ path: '/{proxy+}', methods: [apigwv2.HttpMethod.ANY], integration });
    // The address is open to the internet, so cap how fast it can be called.
    const stage = api.defaultStage?.node.defaultChild as apigwv2.CfnStage;
    stage.defaultRouteSettings = { throttlingRateLimit: 20, throttlingBurstLimit: 40 };

    new route53.ARecord(this, 'McpA', {
      zone,
      recordName: mcpDomain,
      target: route53.RecordTarget.fromAlias(new targets.ApiGatewayv2DomainProperties(domainName.regionalDomainName, domainName.regionalHostedZoneId)),
    });
  }
}
