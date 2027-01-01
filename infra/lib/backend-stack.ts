import { createHash } from 'node:crypto';
import * as path from 'path';
import { Stack, StackProps, RemovalPolicy, Duration, CfnOutput } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as events from 'aws-cdk-lib/aws-events';
import * as backup from 'aws-cdk-lib/aws-backup';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';

const SCHEMA = path.join(__dirname, '../graphql/schema.graphql');
const TIME_ZONE = 'Europe/Amsterdam';

export interface BackendStackProps extends StackProps {
  /** The domain items can be emailed to; unset = email is off. */
  mailDomain?: string;
}

export class TasklisterBackendStack extends Stack {
  /** Shared with the mail stack, which reads and writes the same tables. */
  public readonly tables: Record<'users' | 'folders' | 'lists' | 'members' | 'items' | 'mailboxes', dynamodb.Table>;
  /** Attachment files. Shared with the MCP and mail stacks, which also store and read them. */
  public readonly attachmentsBucket: s3.Bucket;
  public readonly userPool: cognito.UserPool;
  /** Sign-in for the MCP connector (only when the site has a domain). */
  public readonly mcpClient?: cognito.UserPoolClient;
  public readonly authBaseUrl?: string;

  constructor(scope: Construct, id: string, props?: BackendStackProps) {
    super(scope, id, props);

    // ---- DynamoDB (one table per entity; see ARCHITECTURE.md) ----
    const table = (
      logicalId: string,
      tableName: string,
      pk: string,
      sk?: string
    ) =>
      new dynamodb.Table(this, logicalId, {
        tableName,
        partitionKey: { name: pk, type: dynamodb.AttributeType.STRING },
        sortKey: sk ? { name: sk, type: dynamodb.AttributeType.STRING } : undefined,
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: RemovalPolicy.RETAIN,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        // RETAIN guards against deleting the stack; this guards against deleting the table itself.
        deletionProtection: true,
      });

    const usersTable = table('UsersTable', 'TasklisterUsers', 'userId');
    usersTable.addGlobalSecondaryIndex({
      indexName: 'byEmail',
      partitionKey: { name: 'email', type: dynamodb.AttributeType.STRING },
    });
    const foldersTable = table('FoldersTable', 'TasklisterFolders', 'ownerId', 'folderId');
    const listsTable = table('ListsTable', 'TasklisterLists', 'listId');
    const membersTable = table('MembersTable', 'TasklisterListMembers', 'userId', 'listId');
    membersTable.addGlobalSecondaryIndex({
      indexName: 'byList',
      partitionKey: { name: 'listId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
    });
    const itemsTable = table('ItemsTable', 'TasklisterItems', 'listId', 'itemId');
    const recurringTable = table('RecurringTable', 'TasklisterRecurring', 'ownerId', 'recurringId');
    // Routes list email addresses to lists, and counts mails per sender per hour.
    const mailboxesTable = table('MailboxesTable', 'TasklisterMailboxes', 'name');
    // Extra sender addresses and pending claims belong to a user; list addresses have no userId, so they stay out.
    mailboxesTable.addGlobalSecondaryIndex({
      indexName: 'byUser',
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
    });
    const cfnMailboxes = mailboxesTable.node.defaultChild as dynamodb.CfnTable;
    cfnMailboxes.timeToLiveSpecification = { attributeName: 'expiresAt', enabled: true };
    this.tables = { users: usersTable, folders: foldersTable, lists: listsTable, members: membersTable, items: itemsTable, mailboxes: mailboxesTable };

    // ---- Attachments ----
    // Files of at most 256 KB, kept under attachments/<itemId>/<attachmentId>; the item row holds the metadata.
    // Never public: people get a signed link of a minute. Versioned, so a delete or overwrite can be undone for 30 days.
    this.attachmentsBucket = new s3.Bucket(this, 'AttachmentsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      versioned: true,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [{ noncurrentVersionExpiration: Duration.days(30), expiredObjectDeleteMarker: true }],
    });

    // ---- Cognito ----
    // Sign-in is by email + password, and only for accounts an admin has
    // created: self sign-up is off, and nothing is ever emailed (the admin
    // passes on the temporary password). When Google sign-in is added
    // later, a pre-sign-up trigger must reject emails that have no
    // existing user, or Google would let anyone in.
    const userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: 'tasklister-users',
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      accountRecovery: cognito.AccountRecovery.NONE,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    new cognito.CfnUserPoolGroup(this, 'AdminsGroup', {
      userPoolId: userPool.userPoolId,
      groupName: 'Admins',
    });
    // Regular people: a workspace of their own, but no user management.
    // Everyone in neither group is a guest (shared lists only).
    new cognito.CfnUserPoolGroup(this, 'UsersGroup', {
      userPoolId: userPool.userPoolId,
      groupName: 'Users',
    });
    this.userPool = userPool;
    const userPoolClient = userPool.addClient('WebClient', {
      authFlows: { userSrp: true },
      // The web app signs in with SRP only; CDK otherwise turns on OAuth flows with a placeholder callback.
      disableOAuth: true,
      preventUserExistenceErrors: true,
      refreshTokenValidity: Duration.days(30),
    });

    // ---- Sign-in for the MCP connector ----
    // Cognito's own login page (a prefix domain, named after a hash of the site domain so it is unique
    // without containing anything personal) and a separate public app client for MCP clients. Its one
    // return address is the MCP server's own /callback, which passes people on to the client they came
    // from. The web app's client is untouched. AppSync only accepts the web client's tokens (appIdClientRegex) and
    // the MCP server only accepts the MCP client's, so a token of one is refused by the other.
    if (props?.mailDomain) {
      const prefix = `tasklister-${createHash('sha256').update(props.mailDomain).digest('hex').slice(0, 8)}`;
      this.authBaseUrl = userPool.addDomain('AuthDomain', { cognitoDomain: { domainPrefix: prefix } }).baseUrl();
      this.mcpClient = userPool.addClient('McpClient', {
        generateSecret: false,
        oAuth: {
          flows: { authorizationCodeGrant: true },
          scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL],
          callbackUrls: [`https://mcp.${props.mailDomain}/callback`],
        },
        supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
        accessTokenValidity: Duration.hours(1),
        idTokenValidity: Duration.hours(1),
        refreshTokenValidity: Duration.days(30),
        preventUserExistenceErrors: true,
      });
      // Left unset, Cognito allows SRP and custom sign-in with this client id. It signs in through the hosted
      // login page only; the one flow it needs besides that is refreshing a token.
      (this.mcpClient.node.defaultChild as cognito.CfnUserPoolClient).explicitAuthFlows = ['ALLOW_REFRESH_TOKEN_AUTH'];
    }

    // ---- AppSync ----
    const api = new appsync.GraphqlApi(this, 'Api', {
      name: 'tasklister-api',
      definition: appsync.Definition.fromFile(SCHEMA),
      authorizationConfig: {
        defaultAuthorization: {
          authorizationType: appsync.AuthorizationType.USER_POOL,
          // Only the web app's own sign-in. The pool also has the MCP client, whose tokens must never work here.
          userPoolConfig: { userPool, appIdClientRegex: `^${userPoolClient.userPoolClientId}$` },
        },
      },
      logConfig: { fieldLogLevel: appsync.FieldLogLevel.ERROR },
    });

    // ---- API Lambda: every query/mutation resolves here ----
    const env = {
      USERS_TABLE: usersTable.tableName,
      FOLDERS_TABLE: foldersTable.tableName,
      LISTS_TABLE: listsTable.tableName,
      MEMBERS_TABLE: membersTable.tableName,
      ITEMS_TABLE: itemsTable.tableName,
      RECURRING_TABLE: recurringTable.tableName,
      MAILBOXES_TABLE: mailboxesTable.tableName,
      ATTACHMENTS_BUCKET: this.attachmentsBucket.bucketName,
      TZ_NAME: TIME_ZONE,
    };

    const apiFn = new NodejsFunction(this, 'ApiFn', {
      entry: path.join(__dirname, '../lambda/api/index.ts'),
      runtime: lambda.Runtime.NODEJS_26_X,
      timeout: Duration.seconds(15),
      memorySize: 512,
      environment: { ...env, USER_POOL_ID: userPool.userPoolId, ...(props?.mailDomain ? { MAIL_DOMAIN: props.mailDomain } : {}) },
    });
    for (const t of [usersTable, foldersTable, listsTable, membersTable, itemsTable, recurringTable, mailboxesTable]) {
      t.grantReadWriteData(apiFn); // also grants the table's indexes
    }
    this.attachmentsBucket.grantReadWrite(apiFn); // add, delete, and sign download links
    apiFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'cognito-idp:AdminCreateUser',
          'cognito-idp:AdminAddUserToGroup',
          'cognito-idp:AdminRemoveUserFromGroup',
          'cognito-idp:AdminSetUserPassword',
          'cognito-idp:AdminDisableUser',
          'cognito-idp:AdminEnableUser',
          'cognito-idp:AdminUserGlobalSignOut',
          'cognito-idp:ListUsers',
          'cognito-idp:ListUsersInGroup',
        ],
        resources: [userPool.userPoolArn],
      })
    );

    // Direct Lambda resolvers: no mapping templates, the event goes
    // straight to the function and `info.fieldName` picks the handler.
    const apiDS = api.addLambdaDataSource('ApiDataSource', apiFn);
    const fields: Record<string, string[]> = {
      Query: [
        'me', 'listUsers', 'listFolders', 'listLists', 'listMembers', 'listItems',
        'listAgenda', 'listPriority', 'listRecurring', 'linkPreview', 'mailDomain', 'listSenderAddresses', 'attachmentUrl',
      ],
      Mutation: [
        'createUser', 'resetUserPassword', 'setUserEnabled', 'setUserRole',
        'createFolder', 'renameFolder', 'deleteFolder',
        'createList', 'renameList', 'deleteList', 'moveList', 'setListMailName', 'addSenderAddress', 'removeSenderAddress', 'shareList', 'unshareList',
        'createItem', 'updateItem', 'setItemStatus', 'moveItem', 'deleteItem',
        'addSubitem', 'setSubitemStatus', 'deleteSubitem',
        'addAttachment', 'removeAttachment',
        'createRecurring', 'updateRecurring', 'deleteRecurring',
      ],
    };
    for (const [typeName, names] of Object.entries(fields)) {
      for (const fieldName of names) {
        apiDS.createResolver(`${typeName}${fieldName}Resolver`, { typeName, fieldName });
      }
    }

    // ---- Daily recurring-item scheduler ----
    const recurringFn = new NodejsFunction(this, 'RecurringFn', {
      entry: path.join(__dirname, '../lambda/recurring/index.ts'),
      runtime: lambda.Runtime.NODEJS_26_X,
      timeout: Duration.seconds(60),
      environment: env,
    });
    recurringTable.grantReadWriteData(recurringFn);
    itemsTable.grantReadWriteData(recurringFn);
    membersTable.grantReadData(recurringFn);

    // 03:00 UTC = 04:00/05:00 in Amsterdam: items exist by the morning.
    new events.Rule(this, 'RecurringSchedule', {
      schedule: events.Schedule.cron({ minute: '0', hour: '3' }),
      targets: [new targets.LambdaFunction(recurringFn, { retryAttempts: 2 })],
    });

    // ---- Backups ----
    // Point-in-time recovery (35 days, DynamoDB's maximum) covers recent mistakes.
    // On top of that, a daily backup is kept for 90 days.
    const vault = new backup.BackupVault(this, 'BackupVault', {
      backupVaultName: 'TasklisterBackupVault',
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const plan = new backup.BackupPlan(this, 'DailyBackup', { backupPlanName: 'TasklisterDaily' });
    plan.addRule(
      new backup.BackupPlanRule({
        ruleName: 'Daily90Days',
        backupVault: vault,
        scheduleExpression: events.Schedule.cron({ minute: '0', hour: '2' }),
        deleteAfter: Duration.days(90),
      })
    );
    plan.addSelection('Tables', {
      resources: [usersTable, foldersTable, listsTable, membersTable, itemsTable, recurringTable, mailboxesTable].map((t) =>
        backup.BackupResource.fromDynamoDbTable(t)
      ),
    });

    // Cognito has no backup of its own: every day, who may sign in and with which role goes to a bucket.
    // (Passwords can't be exported: after a loss, people are created again with new temporary passwords.)
    const exportBucket = new s3.Bucket(this, 'ExportBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [{ expiration: Duration.days(90) }],
    });
    const exportFn = new NodejsFunction(this, 'UserExportFn', {
      entry: path.join(__dirname, '../lambda/export/users.ts'),
      runtime: lambda.Runtime.NODEJS_26_X,
      timeout: Duration.seconds(60),
      environment: { USER_POOL_ID: userPool.userPoolId, EXPORT_BUCKET: exportBucket.bucketName },
    });
    exportBucket.grantPut(exportFn);
    exportFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:ListUsers', 'cognito-idp:ListUsersInGroup'],
        resources: [userPool.userPoolArn],
      })
    );
    new events.Rule(this, 'UserExportSchedule', {
      schedule: events.Schedule.cron({ minute: '30', hour: '2' }),
      targets: [new targets.LambdaFunction(exportFn, { retryAttempts: 2 })],
    });

    new CfnOutput(this, 'ApiUrl', { value: api.graphqlUrl });
    new CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new CfnOutput(this, 'UserPoolClientId', { value: userPoolClient.userPoolClientId });
  }
}
