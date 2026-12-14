import { test } from 'node:test';
import assert from 'node:assert/strict';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { TasklisterBackendStack } from '../lib/backend-stack';
import {
  MAX_ATTACHMENT_BYTES,
  cleanContentType,
  cleanFileName,
  contentDisposition,
  decodeBase64,
  isPdf,
  objectKey,
} from '../lambda/shared/attachments';
import { UserError } from '../lambda/shared/db';

test('file names lose paths, control and invisible characters, and are cut', () => {
  assert.equal(cleanFileName('  report.pdf '), 'report.pdf');
  assert.equal(cleanFileName('../../etc/passwd'), '_.._etc_passwd');
  assert.equal(cleanFileName('a‮gnp.exe'), 'agnp.exe', 'a bidi override can not disguise the extension');
  assert.equal(cleanFileName('line\nbreak\u0000.txt'), 'linebreak.txt');
  assert.equal(cleanFileName('x'.repeat(300)).length, 100);
  for (const bad of ['', '   ', '...', null, 5, '​']) assert.throws(() => cleanFileName(bad), UserError);
});

test('content types are normalised; anything odd becomes a plain download type', () => {
  assert.equal(cleanContentType('Application/PDF; charset=x'), 'application/pdf');
  assert.equal(cleanContentType('text/plain'), 'text/plain');
  for (const bad of [undefined, null, '', 'nonsense', 'a/b\r\nSet-Cookie: x', 'text/html"; x', 7]) {
    assert.equal(cleanContentType(bad), 'application/octet-stream', String(bad));
  }
});

test('downloads are always attachments, with a header-safe name', () => {
  assert.equal(contentDisposition('report.pdf'), `attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`);
  const h = contentDisposition('na"me é(1).svg');
  assert.match(h, /^attachment; filename="na_me _\(1\)\.svg"; filename\*=UTF-8''na%22me%20%C3%A9%281%29\.svg$/);
  assert.ok(!/[\r\n]/.test(h));
});

test('uploads are decoded strictly and capped at 256 KB', () => {
  assert.equal(decodeBase64(Buffer.from('hello').toString('base64')).toString(), 'hello');
  assert.equal(decodeBase64('aGVs\nbG8=').toString(), 'hello', 'line breaks are tolerated');
  assert.equal(decodeBase64(Buffer.alloc(MAX_ATTACHMENT_BYTES, 1).toString('base64')).length, MAX_ATTACHMENT_BYTES);
  assert.throws(() => decodeBase64(Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 1).toString('base64')), /at most 256 KB/);
  assert.throws(() => decodeBase64('x'.repeat(MAX_ATTACHMENT_BYTES * 2)), /at most 256 KB/, 'refused before decoding');
  for (const bad of ['', '!!!!', 'abc$', 'a', undefined, 42]) assert.throws(() => decodeBase64(bad), UserError, String(bad));
});

test('only real PDFs are PDFs', () => {
  assert.equal(isPdf(Buffer.from('%PDF-1.7\n...')), true);
  assert.equal(isPdf(Buffer.from('<html>%PDF-')), false);
  assert.equal(isPdf(Buffer.alloc(0)), false);
});

test('the object key has no file name and no list', () => {
  assert.equal(objectKey('item1', 'att1'), 'attachments/item1/att1');
});

const template = Template.fromStack(new TasklisterBackendStack(new App(), 'TestAttachments', { mailDomain: 'lists.example.com' }));

test('the attachments bucket is private, encrypted, versioned and kept when the stack goes', () => {
  const buckets = Object.values(template.findResources('AWS::S3::Bucket')) as { Properties: Record<string, unknown>; DeletionPolicy?: string }[];
  const b = buckets.find((x) => (x.Properties.VersioningConfiguration as { Status?: string } | undefined)?.Status === 'Enabled');
  assert.ok(b, 'a versioned bucket exists');
  assert.equal(b.DeletionPolicy, 'Retain');
  assert.deepEqual(b.Properties.PublicAccessBlockConfiguration, {
    BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true,
  });
  assert.ok(b.Properties.BucketEncryption);
});

test('the API exposes the three attachment operations', () => {
  const fields = Object.values(template.findResources('AWS::AppSync::Resolver')).map((r) => (r as { Properties: { FieldName: string } }).Properties.FieldName);
  for (const f of ['addAttachment', 'removeAttachment', 'attachmentUrl']) assert.ok(fields.includes(f), f);
});
