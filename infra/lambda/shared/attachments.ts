import { randomBytes } from 'node:crypto';
import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, tables, newId, nowIso, UserError } from './db';
import type { AttachmentRow } from './types';

/** Small on purpose: a file travels inside one request, so there is no separate upload step. */
export const MAX_ATTACHMENT_BYTES = 265 * 1024;
export const MAX_ATTACHMENTS = 10;
export const FILE_NAME_MAX = 100;
/** How long a download link works. Links are bearer tokens, so they are short-lived. */
export const DOWNLOAD_SECONDS = 60;

const s3 = new S3Client({});
const bucket = () => {
  const b = process.env.ATTACHMENTS_BUCKET;
  if (!b) throw new UserError('Attachments are not set up.');
  return b;
};

/** `<itemId>/<attachmentId>`: no file name in the key, and no list, so moving an item moves nothing. */
export const objectKey = (itemId: string, attachmentId: string) => `attachments/${itemId}/${attachmentId}`;

/** A file name that is safe to show and to put in a header: no path, control or invisible formatting characters. */
export function cleanFileName(value: unknown): string {
  const raw = typeof value === 'string' ? value : '';
  // eslint-disable-next-line no-control-regex
  const s = raw.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/[\\/]+/g, '_')
    .trim()
    .replace(/^\.+/, '');
  if (!s) throw new UserError('The file needs a name.');
  return s.length <= FILE_NAME_MAX ? s : s.slice(0, FILE_NAME_MAX);
}

export function cleanContentType(value: unknown): string {
  const s = typeof value === 'string' ? value.trim().toLowerCase().split(';')[0].trim() : '';
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,60}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,60}$/.test(s) ? s : 'application/octet-stream';
}

/** Always a download, never shown by the browser: an uploaded HTML or SVG file must not run on our origin. */
export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/** Decodes base64 sent by a client, refusing bad input and oversize files before decoding anything. */
export function decodeBase64(data: unknown): Buffer {
  if (typeof data !== 'string' || !data) throw new UserError('The file is empty.');
  const b64 = data.replace(/\s+/g, '');
  if (Math.ceil((b64.length / 4) * 3) > MAX_ATTACHMENT_BYTES + 3) throw tooBig();
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 === 1) throw new UserError('The file is not valid base64.');
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) throw new UserError('The file is empty.');
  if (buf.length > MAX_ATTACHMENT_BYTES) throw tooBig();
  return buf;
}

const tooBig = () => new UserError(`Files can be at most ${Math.floor(MAX_ATTACHMENT_BYTES / 1024)} KB.`);

export const isPdf = (data: Buffer) => data.subarray(0, 5).toString('latin1') === '%PDF-';

/**
 * Stores a file and adds it to the item's row. The caller has already checked that the person may do this.
 * The object is written first, so a row never points at nothing; if the row can't take it, the object is removed again.
 */
export async function storeAttachment(
  listId: string,
  itemId: string,
  file: { name: string; contentType: string; data: Buffer }
): Promise<AttachmentRow> {
  if (!file.data.length) throw new UserError('The file is empty.');
  if (file.data.length > MAX_ATTACHMENT_BYTES) throw tooBig();
  const row: AttachmentRow = {
    attachmentId: `${newId()}${randomBytes(2).toString('hex')}`,
    name: file.name,
    contentType: file.contentType,
    size: file.data.length,
    createdAt: nowIso(),
  };
  const Key = objectKey(itemId, row.attachmentId);
  await s3.send(new PutObjectCommand({ Bucket: bucket(), Key, Body: file.data, ContentType: row.contentType, ContentLength: file.data.length }));
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: tables.items,
        Key: { listId, itemId },
        UpdateExpression: 'SET attachments = list_append(if_not_exists(attachments, :none), :one)',
        ConditionExpression: 'attribute_exists(itemId) AND (attribute_not_exists(attachments) OR size(attachments) < :max)',
        ExpressionAttributeValues: { ':none': [], ':one': [row], ':max': MAX_ATTACHMENTS },
      })
    );
  } catch (e) {
    await deleteObjects([Key]);
    if ((e as { name?: string }).name === 'ConditionalCheckFailedException') {
      throw new UserError(`An item can have at most ${MAX_ATTACHMENTS} attachments.`);
    }
    throw e;
  }
  return row;
}

/** Removes objects; a failure is logged, not raised: the row is already gone and bucket versioning keeps a copy anyway. */
export async function deleteObjects(keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) {
    try {
      await s3.send(
        new DeleteObjectsCommand({
          Bucket: bucket(),
          Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
        })
      );
    } catch (e) {
      console.error('attachment delete', e);
    }
  }
}

export const keysOf = (itemId: string, attachments: AttachmentRow[] | undefined) =>
  (attachments ?? []).map((a) => objectKey(itemId, a.attachmentId));

export async function downloadUrl(itemId: string, a: AttachmentRow, seconds = DOWNLOAD_SECONDS): Promise<string> {
  return getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: bucket(),
      Key: objectKey(itemId, a.attachmentId),
      ResponseContentDisposition: contentDisposition(a.name),
      ResponseContentType: a.contentType,
    }),
    { expiresIn: seconds }
  );
}

/** The file itself, for the MCP server to hand small text files straight to a model. */
export async function readObject(itemId: string, a: AttachmentRow): Promise<Buffer> {
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket(), Key: objectKey(itemId, a.attachmentId) }));
  return Buffer.from(await res.Body!.transformToByteArray());
}
