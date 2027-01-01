import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { TasklisterBackendStack } from '../lib/backend-stack';
import { TasklisterMailStack } from '../lib/mail-stack';

const env = { account: '111111111111', region: 'eu-west-1' };

function records(mailDomain: string) {
  const app = new App();
  const backend = new TasklisterBackendStack(app, 'TestBackend', { env, mailDomain });
  const stack = new TasklisterMailStack(app, 'TestMail', { env, backend, hostedZoneId: 'ZTEST', zoneName: 'example.com', mailDomain });
  const found = Object.values(Template.fromStack(stack).findResources('AWS::Route53::RecordSet')) as {
    Properties: { Name: string; Type: string; ResourceRecords: string[] };
  }[];
  return found
    .map((r) => r.Properties)
    .filter((r) => r.Type === 'TXT' || r.Type === 'CAA')
    .map((r) => [r.Name, r.Type, r.ResourceRecords])
    .sort();
}

const dmarc = ['_dmarc.example.com.', 'TXT', ['"v=DMARC1; p=reject; sp=reject"']];
const caa = [
  'example.com.',
  'CAA',
  ['0 issue "amazon.com"', '0 issue "amazontrust.com"', '0 issue "awstrust.com"', '0 issue "amazonaws.com"'],
];
const spf = (name: string) => [name, 'TXT', ['"v=spf1 -all"']];

test('no one may send mail as the zone or the mail domain, and only Amazon may issue certificates', () => {
  assert.deepEqual(records('lists.example.com'), [dmarc, caa, spf('example.com.'), spf('lists.example.com.')]);
});

test('a site at the zone itself gets one SPF record, not two with the same name', () => {
  assert.deepEqual(records('example.com'), [dmarc, caa, spf('example.com.')]);
});
