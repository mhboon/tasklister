import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { TasklisterBackendStack } from '../lib/backend-stack';

// The pool has two app clients: the web app's and the MCP connector's. Tokens of the second must never
// work against the app's own API, which would hand an MCP client full rights (delete, user management).
const template = Template.fromStack(new TasklisterBackendStack(new App(), 'TestBackend', { mailDomain: 'lists.example.com' }));

test('the app API only accepts tokens of the web app client', () => {
  const [api] = Object.values(template.findResources('AWS::AppSync::GraphQLApi')) as { Properties: { UserPoolConfig: { AppIdClientRegex: unknown } } }[];
  const regex = JSON.stringify(api.Properties.UserPoolConfig.AppIdClientRegex);
  assert.ok(regex, 'AppIdClientRegex is set');
  const web = Object.entries(template.findResources('AWS::Cognito::UserPoolClient')).find(([id]) => id.startsWith('UserPoolWebClient'));
  assert.ok(web, 'the web client exists');
  assert.ok(regex.includes(web![0]), 'the regex names the web client, not the MCP one');
  assert.ok(!regex.includes('McpClient'));
});

test('the MCP client is a public code-flow client with only the server\'s own callback and no password flows', () => {
  const clients = Object.entries(template.findResources('AWS::Cognito::UserPoolClient')) as [string, { Properties: Record<string, unknown> }][];
  const mcp = clients.find(([id]) => id.startsWith('UserPoolMcpClient'))![1].Properties;
  assert.equal(mcp.GenerateSecret, false);
  assert.deepEqual(mcp.AllowedOAuthFlows, ['code']);
  assert.deepEqual(mcp.CallbackURLs, ['https://mcp.lists.example.com/callback']);
  assert.deepEqual(mcp.SupportedIdentityProviders, ['COGNITO']);
  assert.deepEqual(mcp.ExplicitAuthFlows, ['ALLOW_REFRESH_TOKEN_AUTH'], 'no SRP or password sign-in with this client id');
});
