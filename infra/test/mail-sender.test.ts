import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { S3Client } from '@aws-sdk/client-s3';
import type { SESEvent } from 'aws-lambda';
import { handler as gate } from '../lambda/mail/gate';
import { handler as processMail } from '../lambda/mail/process';
import { ddb } from '../lambda/shared/db';

// The two mail functions run for real here, on a small in-memory copy of the tables:
// Jane has an account with an Inbox and has asked to add work@example.net as a sender address.
Object.assign(process.env, {
  USERS_TABLE: 'users', MEMBERS_TABLE: 'members', MAILBOXES_TABLE: 'mailboxes', ITEMS_TABLE: 'items',
  MAIL_DOMAIN: 'lists.example.com', MAIL_BUCKET: 'mail', USER_POOL_ID: 'pool', AWS_REGION: 'eu-west-1',
});

type Input = Record<string, never> & { TableName: string; Key: Record<string, string>; Item: { title: string } };
let mailboxes: Map<string, Record<string, unknown>>;
let items: string[];
let stored: string;

beforeEach(() => {
  items = [];
  mailboxes = new Map([
    ['claim#TL-ABC234', { kind: 'CLAIM', userId: 'jane', email: 'work@example.net', expiresAt: Date.now() / 1000 + 3600 }],
  ]);
});

const fake = (target: object, send: (name: string, input: Input) => unknown) =>
  Object.assign(target, { send: async (c: { constructor: { name: string }; input: Input }) => send(c.constructor.name, c.input) });

fake(ddb, (name, input) => {
  if (name === 'TransactWriteCommand') {
    const [put, del] = (input as unknown as { TransactItems: [{ Put: { Item: { name: string } } }, { Delete: { Key: { name: string } } }] }).TransactItems;
    mailboxes.set(put.Put.Item.name, put.Put.Item);
    mailboxes.delete(del.Delete.Key.name);
    return {};
  }
  if (name === 'QueryCommand') {
    const email = (input.ExpressionAttributeValues as Record<string, string>)[':e'];
    return { Items: email === 'jane@example.com' ? [{ userId: 'jane', email }] : [] };
  }
  if (name === 'UpdateCommand') return { Attributes: { n: 1 } };
  if (name === 'PutCommand') {
    items.push(input.Item.title);
    return {};
  }
  if (input.TableName === 'mailboxes') return { Item: mailboxes.get(input.Key.name) };
  if (input.TableName === 'users') return { Item: input.Key.userId === 'jane' ? { userId: 'jane', email: 'jane@example.com' } : undefined };
  return { Item: input.Key.userId === 'jane' ? { ...input.Key, role: 'OWNER' } : undefined };
});
fake(CognitoIdentityProviderClient.prototype, () => ({ Enabled: true }));
fake(S3Client.prototype, (name) => (name === 'GetObjectCommand' ? { Body: { transformToByteArray: async () => Buffer.from(stored) } } : {}));

interface Mail {
  /** From headers, as in the message. */
  from: string[];
  /** What the SES event shows of them, if not the same. */
  eventFrom?: string[];
  truncated?: boolean;
  subject?: string;
  dmarcDomain?: string;
  headers?: { name: string; value: string }[];
}

/** The SES event for a mail that passed every scan; also stores the mail itself. */
function receive(m: Mail): SESEvent {
  const subject = m.subject ?? 'Buy milk';
  stored = [...m.from.map((f) => `From: ${f}`), `Subject: ${subject}`, 'To: me@lists.example.com', '', 'From: body@example.org', ''].join('\r\n');
  const shown = m.eventFrom ?? m.from;
  const pass = { status: 'PASS' };
  const auth = m.dmarcDomain
    ? [{ name: 'Authentication-Results', value: `amazonses.com; spf=pass client-ip=192.0.2.1; dkim=pass header.i=@${m.dmarcDomain}; dmarc=pass header.from=${m.dmarcDomain};` }]
    : [];
  return {
    Records: [{
      ses: {
        mail: {
          messageId: 'm1',
          headersTruncated: m.truncated ?? false,
          headers: [...auth, ...(m.headers ?? []), ...shown.map((value) => ({ name: 'From', value })), { name: 'Subject', value: subject }],
          commonHeaders: { from: m.from.slice(0, 1), subject },
        },
        receipt: { recipients: ['me@lists.example.com'], dmarcVerdict: pass, spamVerdict: pass, virusVerdict: pass },
      },
    }],
  } as unknown as SESEvent;
}

const accepted = async (m: Mail) => (await gate(receive(m))).disposition === 'CONTINUE';
async function added(m: Mail): Promise<string[]> {
  await processMail(receive(m));
  return items;
}

test('mail from a registered address becomes an item', async () => {
  for (const from of ['jane@example.com', '"Doe, Jane" <Jane@Example.com>', '=?UTF-8?Q?Jan=C3=A9?=\r\n <jane@example.com>']) {
    items = [];
    assert.equal(await accepted({ from: [from], dmarcDomain: 'example.com' }), true, from);
    assert.deepEqual(await added({ from: [from], dmarcDomain: 'example.com' }), ['Buy milk'], from);
  }
});

const FORGED: [string, Mail][] = [
  ['address in the display name', { from: ['"<jane@example.com>" <x@other.example>'] }],
  ['address in a comment', { from: ['(<jane@example.com>) x@other.example'] }],
  ['two addresses', { from: ['<jane@example.com>, <x@other.example>'] }],
  ['two From headers', { from: ['jane@example.com', 'x@other.example'] }],
];

for (const [what, mail] of FORGED) {
  test(`neither function takes a sender from an ambiguous From: ${what}`, async () => {
    assert.equal(await accepted(mail), false);
    assert.deepEqual(await added(mail), []);
  });

  test(`a sender address can't be verified with an ambiguous From: ${what}`, async () => {
    const claim = { ...mail, subject: 'TL-ABC234', from: mail.from.map((f) => f.replace('jane@example.com', 'work@example.net')) };
    assert.equal(await accepted(claim), false);
    await processMail(receive(claim));
    assert.equal(mailboxes.has('alias#work@example.net'), false);
  });
}

test('the address must be in the domain SES checked DMARC for', async () => {
  assert.equal(await accepted({ from: ['jane@example.com'], dmarcDomain: 'other.example' }), false);
  // Only SES's own result counts, and that is the first one.
  const forged = { name: 'Authentication-Results', value: 'amazonses.com; dmarc=pass header.from=example.com' };
  assert.equal(await accepted({ from: ['jane@example.com'], dmarcDomain: 'other.example', headers: [forged] }), false);
  // An unrelated server's result says nothing.
  const relay = { name: 'Authentication-Results', value: 'mx.example.org; dmarc=pass header.from=example.org' };
  assert.equal(await accepted({ from: ['jane@example.com'], headers: [relay] }), true);
});

test('with the headers cut off, the stored message decides', async () => {
  const cut = { truncated: true, eventFrom: [] };
  assert.equal(await accepted({ from: ['Jane <jane@example.com>'], ...cut }), true);
  assert.deepEqual(await added({ from: ['Jane <jane@example.com>'], ...cut }), ['Buy milk']);
  items = [];
  for (const eventFrom of [[], ['jane@example.com']]) {
    assert.deepEqual(await added({ from: ['jane@example.com', 'x@other.example'], truncated: true, eventFrom }), []);
  }
  assert.equal(await accepted({ from: ['jane@example.com'], eventFrom: [] }), false, 'no From header at all');
});

test('a sender address is verified by mail from it, and creates no item', async () => {
  const mail = { from: ['Jane <work@example.net>'], subject: 'Code TL-ABC234' };
  assert.equal(await accepted(mail), false);
  assert.equal(mailboxes.has('alias#work@example.net'), true);
  assert.equal(await accepted({ from: ['Jane <work@example.net>'] }), true, 'and is then a sender');
});

test('with the headers cut off, a sender address is verified against the stored message', async () => {
  const mail = { from: ['Jane <work@example.net>'], subject: 'Code TL-ABC234', truncated: true };
  assert.equal(await accepted(mail), true);
  assert.equal(mailboxes.has('alias#work@example.net'), false, 'not by the gate');
  await processMail(receive({ ...mail, from: [...mail.from, 'x@other.example'], eventFrom: mail.from }));
  assert.equal(mailboxes.has('alias#work@example.net'), false, 'not with a second From header');
  assert.deepEqual(await added(mail), []);
  assert.equal(mailboxes.has('alias#work@example.net'), true);
});
