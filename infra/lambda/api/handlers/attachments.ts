import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ddb, tables, UserError } from '../../shared/db';
import { requireMember, requireUser } from '../../shared/access';
import { getItemDto, getItemRow } from '../../shared/items';
import {
  cleanContentType,
  cleanFileName,
  decodeBase64,
  deleteObjects,
  downloadUrl,
  objectKey,
  storeAttachment,
} from '../../shared/attachments';
import type { Ctx } from '../../shared/types';

async function requireItemRow(listId: string, itemId: string) {
  const row = await getItemRow(listId, itemId);
  if (!row || row.parentId) throw new UserError('Item not found.');
  return row;
}

/** Users and admins may add files to items they can reach; guests may not. `data` is the file, base64. */
export async function addAttachment(
  ctx: Ctx,
  args: { listId: string; itemId: string; name: string; contentType?: string | null; data: string }
) {
  requireUser(ctx);
  await requireMember(ctx, args.listId);
  await requireItemRow(args.listId, args.itemId);
  await storeAttachment(args.listId, args.itemId, {
    name: cleanFileName(args.name),
    contentType: cleanContentType(args.contentType),
    data: decodeBase64(args.data),
  });
  return getItemDto(args.listId, args.itemId);
}

export async function removeAttachment(ctx: Ctx, args: { listId: string; itemId: string; attachmentId: string }) {
  requireUser(ctx);
  await requireMember(ctx, args.listId);
  const row = await requireItemRow(args.listId, args.itemId);
  const index = (row.attachments ?? []).findIndex((a) => a.attachmentId === args.attachmentId);
  if (index < 0) throw new UserError('Attachment not found.');
  try {
    // The condition makes sure the index still points at this file if someone else changed the list meanwhile.
    await ddb.send(
      new UpdateCommand({
        TableName: tables.items,
        Key: { listId: args.listId, itemId: args.itemId },
        UpdateExpression: `REMOVE attachments[${index}]`,
        ConditionExpression: `attachments[${index}].attachmentId = :id`,
        ExpressionAttributeValues: { ':id': args.attachmentId },
      })
    );
  } catch (e) {
    if ((e as { name?: string }).name === 'ConditionalCheckFailedException') throw new UserError('Attachment not found. Please try again.');
    throw e;
  }
  await deleteObjects([objectKey(args.itemId, args.attachmentId)]);
  return getItemDto(args.listId, args.itemId);
}

/** One attachment of an item the caller can reach (any member, guests included: they can already read the item). */
export async function findAttachment(ctx: Ctx, args: { listId: string; itemId: string; attachmentId: string }) {
  await requireMember(ctx, args.listId);
  const row = await requireItemRow(args.listId, args.itemId);
  const a = (row.attachments ?? []).find((x) => x.attachmentId === args.attachmentId);
  if (!a) throw new UserError('Attachment not found.');
  return a;
}

/** A short-lived signed link that downloads the file. */
export async function attachmentUrl(ctx: Ctx, args: { listId: string; itemId: string; attachmentId: string }) {
  return downloadUrl(args.itemId, await findAttachment(ctx, args));
}
