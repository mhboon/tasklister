import { UserError } from '../shared/db';
import * as folders from '../api/handlers/folders';
import * as attachments from '../api/handlers/attachments';
import * as items from '../api/handlers/items';
import * as lists from '../api/handlers/lists';
import * as users from '../api/handlers/users';
import { MAX_ATTACHMENT_BYTES, downloadUrl, readObject } from '../shared/attachments';
import type { ItemDto } from '../shared/items';
import type { Ctx } from '../shared/types';
import type { ToolDef, ToolResult } from './protocol';

// MCP clients say "priority"; the app stores it as `criticality`.
const PRIORITY = { type: ['string', 'null'], enum: ['HIGH', 'MEDIUM', 'LOW', null], description: 'HIGH, MEDIUM or LOW; null for none' };
const str = (description: string) => ({ type: 'string', description });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

export const TOOLS: ToolDef[] = [
  { name: 'list_lists', description: 'Your lists (the Inbox first) with the number of open items and whether each is shared.', inputSchema: obj({}), annotations: READ },
  { name: 'list_folders', description: 'Your folders. A folder only exists for you; it groups lists.', inputSchema: obj({}), annotations: READ },
  {
    name: 'get_items',
    description: 'The items of one list. Open items only unless include_completed is true.',
    inputSchema: obj({ list_id: str('Id from list_lists'), include_completed: { type: 'boolean' } }, ['list_id']),
    annotations: READ,
  },
  { name: 'get_agenda', description: 'Open items with a due date across all your lists, oldest first.', inputSchema: obj({}), annotations: READ },
  { name: 'get_priorities', description: 'Open items that have a priority, across all your lists.', inputSchema: obj({}), annotations: READ },
  {
    name: 'create_item',
    description: 'Adds an item to a list. due_date is YYYY-MM-DD.',
    inputSchema: obj({ list_id: str('Id from list_lists'), title: str('Short title'), notes: str('Longer text'), due_date: str('YYYY-MM-DD'), priority: PRIORITY }, ['list_id', 'title']),
    annotations: WRITE,
  },
  {
    name: 'update_item',
    description: 'Changes an item. Only the fields you pass change; pass null for notes, due_date or priority to clear them.',
    inputSchema: obj(
      { list_id: str('The list the item is in'), item_id: str('Id from get_items'), title: str('New title'), notes: { type: ['string', 'null'] }, due_date: { type: ['string', 'null'], description: 'YYYY-MM-DD or null' }, priority: PRIORITY },
      ['list_id', 'item_id']
    ),
    annotations: { ...WRITE, idempotentHint: true },
  },
  {
    name: 'set_item_done',
    description: 'Completes an item (done = true) or reopens it (done = false).',
    inputSchema: obj({ list_id: str('The list the item is in'), item_id: str('Id from get_items'), done: { type: 'boolean' } }, ['list_id', 'item_id', 'done']),
    annotations: { ...WRITE, idempotentHint: true },
  },
  {
    name: 'move_item',
    description: 'Moves an item, with its subitems, to another list you belong to.',
    inputSchema: obj({ list_id: str('The list the item is in'), item_id: str('Id from get_items'), target_list_id: str('The list to move it to') }, ['list_id', 'item_id', 'target_list_id']),
    annotations: WRITE,
  },
  {
    name: 'add_subitem',
    description: 'Adds a subitem (a small step) to an item.',
    inputSchema: obj({ list_id: str('The list the item is in'), item_id: str('Id from get_items'), title: str('Title') }, ['list_id', 'item_id', 'title']),
    annotations: WRITE,
  },
  {
    name: 'set_subitem_done',
    description: 'Completes or reopens a subitem.',
    inputSchema: obj({ list_id: str('The list the item is in'), item_id: str('Id from get_items'), subitem_id: str('Id from get_items'), done: { type: 'boolean' } }, ['list_id', 'item_id', 'subitem_id', 'done']),
    annotations: { ...WRITE, idempotentHint: true },
  },
  {
    name: 'add_attachment',
    description: `Attaches a file to an item (at most ${Math.floor(MAX_ATTACHMENT_BYTES / 1024)} KB, 10 per item). Pass plain text as text, or any file as content_base64.`,
    inputSchema: obj(
      {
        list_id: str('The list the item is in'),
        item_id: str('Id from get_items'),
        name: str('File name, e.g. notes.txt'),
        content_type: str('e.g. text/plain or application/pdf; defaults to a plain download'),
        text: str('The file\'s content, when it is text'),
        content_base64: str('The file\'s content, base64 encoded'),
      },
      ['list_id', 'item_id', 'name']
    ),
    annotations: WRITE,
  },
  {
    name: 'get_attachment',
    description: 'A file attached to an item (ids are in get_items). Gives a download link valid for 5 minutes and, for text files, the text itself.',
    inputSchema: obj({ list_id: str('The list the item is in'), item_id: str('Id from get_items'), attachment_id: str('Id from get_items') }, ['list_id', 'item_id', 'attachment_id']),
    annotations: READ,
  },
  {
    name: 'create_list',
    description: 'Creates a list, optionally inside one of your folders.',
    inputSchema: obj({ name: str('List name'), folder_id: str('Id from list_folders') }, ['name']),
    annotations: WRITE,
  },
  {
    name: 'rename_list',
    description: 'Renames a list you own.',
    inputSchema: obj({ list_id: str('Id from list_lists'), name: str('New name') }, ['list_id', 'name']),
    annotations: { ...WRITE, idempotentHint: true },
  },
  {
    name: 'move_list',
    description: 'Puts a list in one of your folders, or at the top level when folder_id is left out.',
    inputSchema: obj({ list_id: str('Id from list_lists'), folder_id: str('Id from list_folders') }, ['list_id']),
    annotations: { ...WRITE, idempotentHint: true },
  },
  { name: 'create_folder', description: 'Creates a folder.', inputSchema: obj({ name: str('Folder name') }, ['name']), annotations: WRITE },
  {
    name: 'rename_folder',
    description: 'Renames a folder.',
    inputSchema: obj({ folder_id: str('Id from list_folders'), name: str('New name') }, ['folder_id', 'name']),
    annotations: { ...WRITE, idempotentHint: true },
  },
];

const text = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

const item = (i: ItemDto) => ({
  id: i.itemId,
  list_id: i.listId,
  list: i.listName ?? undefined,
  title: i.title,
  notes: i.notes ?? undefined,
  done: i.status === 'DONE',
  due_date: i.dueDate ?? undefined,
  priority: i.criticality ?? undefined,
  created_at: i.createdAt,
  attachments: i.attachments.length ? i.attachments.map((a) => ({ id: a.attachmentId, name: a.name, type: a.contentType, bytes: a.size })) : undefined,
  subitems: i.subitems.map((s) => ({ id: s.subitemId, title: s.title, done: s.status === 'DONE' })),
});

type Summary = Awaited<ReturnType<typeof lists.listLists>>[number];
const list = (l: Summary) => ({
  id: l.listId,
  name: l.name,
  inbox: l.isInbox || undefined,
  open_items: l.openCount,
  shared: l.memberCount > 1 || !l.isOwner || undefined,
  owner: l.isOwner ? undefined : l.ownerName,
  folder_id: l.folderId ?? undefined,
});

const s = (a: Record<string, unknown>, k: string): string => String(a[k] ?? '');
const opt = (a: Record<string, unknown>, k: string): string | undefined => (typeof a[k] === 'string' ? (a[k] as string) : undefined);

async function run(ctx: Ctx, name: string, a: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case 'list_lists':
      return (await lists.listLists(ctx)).map(list);
    case 'list_folders':
      return (await folders.listFolders(ctx)).map((f) => ({ id: f.folderId, name: f.name }));
    case 'get_items': {
      const all = await items.listItems(ctx, { listId: s(a, 'list_id') });
      return all.filter((i) => a.include_completed === true || i.status === 'OPEN').map(item);
    }
    case 'get_agenda':
      return (await items.listAgenda(ctx)).map(item);
    case 'get_priorities':
      return (await items.listPriority(ctx)).map(item);
    case 'create_item':
      return item(await items.createItem(ctx, { listId: s(a, 'list_id'), title: s(a, 'title'), notes: opt(a, 'notes'), dueDate: opt(a, 'due_date'), criticality: opt(a, 'priority') }));
    case 'update_item': {
      const patch: { title?: string; notes?: string | null; dueDate?: string | null; criticality?: string | null } = {};
      if (typeof a.title === 'string') patch.title = a.title;
      if ('notes' in a) patch.notes = (a.notes as string | null) ?? null;
      if ('due_date' in a) patch.dueDate = (a.due_date as string | null) ?? null;
      if ('priority' in a) patch.criticality = (a.priority as string | null) ?? null;
      return item(await items.updateItem(ctx, { listId: s(a, 'list_id'), itemId: s(a, 'item_id'), patch }));
    }
    case 'set_item_done':
      return item(await items.setItemStatus(ctx, { listId: s(a, 'list_id'), itemId: s(a, 'item_id'), status: a.done === true ? 'DONE' : 'OPEN' }));
    case 'move_item':
      return item(await items.moveItem(ctx, { listId: s(a, 'list_id'), itemId: s(a, 'item_id'), targetListId: s(a, 'target_list_id') }));
    case 'add_subitem':
      return item(await items.addSubitem(ctx, { listId: s(a, 'list_id'), itemId: s(a, 'item_id'), title: s(a, 'title') }));
    case 'set_subitem_done':
      return item(await items.setSubitemStatus(ctx, { listId: s(a, 'list_id'), itemId: s(a, 'item_id'), subitemId: s(a, 'subitem_id'), status: a.done === true ? 'DONE' : 'OPEN' }));
    case 'add_attachment': {
      const data = typeof a.text === 'string' ? Buffer.from(a.text, 'utf8').toString('base64') : s(a, 'content_base64');
      const type = opt(a, 'content_type') ?? (typeof a.text === 'string' ? 'text/plain' : undefined);
      return item(await attachments.addAttachment(ctx, { listId: s(a, 'list_id'), itemId: s(a, 'item_id'), name: s(a, 'name'), contentType: type, data }));
    }
    case 'get_attachment': {
      const args = { listId: s(a, 'list_id'), itemId: s(a, 'item_id'), attachmentId: s(a, 'attachment_id') };
      const att = await attachments.findAttachment(ctx, args);
      const isText = att.contentType.startsWith('text/') || att.contentType === 'application/json';
      return {
        name: att.name,
        type: att.contentType,
        bytes: att.size,
        download_url: await downloadUrl(args.itemId, att, 300),
        expires_in_seconds: 300,
        text: isText ? (await readObject(args.itemId, att)).toString('utf8') : undefined,
      };
    }
    case 'create_list':
      return list(await lists.createList(ctx, { name: s(a, 'name'), folderId: opt(a, 'folder_id') }));
    case 'rename_list':
      return list(await lists.renameList(ctx, { listId: s(a, 'list_id'), name: s(a, 'name') }));
    case 'move_list':
      return list(await lists.moveList(ctx, { listId: s(a, 'list_id'), folderId: opt(a, 'folder_id') ?? null }));
    case 'create_folder': {
      const f = await folders.createFolder(ctx, { name: s(a, 'name') });
      return { id: f.folderId, name: f.name };
    }
    case 'rename_folder': {
      const f = await folders.renameFolder(ctx, { folderId: s(a, 'folder_id'), name: s(a, 'name') });
      return { id: f.folderId, name: f.name };
    }
    default:
      throw new UserError('Unknown tool');
  }
}

/** Runs a tool as this person. Their own mistakes (a missing list, a bad date) come back as text the client can act on. */
export async function runTool(ctx: Ctx, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  try {
    await users.ensureUser(ctx); // first contact creates the user row and Inbox, as in the app
    return text(await run(ctx, name, args));
  } catch (e) {
    if (e instanceof UserError) return { content: [{ type: 'text', text: e.message }], isError: true };
    console.error('mcp tool', name, e);
    return { content: [{ type: 'text', text: 'Something went wrong. Please try again.' }], isError: true };
  }
}
