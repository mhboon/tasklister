export type Criticality = 'HIGH' | 'MEDIUM' | 'LOW';
export type Status = 'OPEN' | 'DONE';

/** Guests only work in lists shared with them; users have a workspace of their own; admins also manage people. */
export type Role = 'ADMIN' | 'USER' | 'GUEST';

export interface Ctx {
  userId: string;
  email: string;
  role: Role;
  isAdmin: boolean;
}

export interface UserRow { userId: string; email: string; displayName: string; createdAt: string }
export interface FolderRow { ownerId: string; folderId: string; name: string }
export interface ListRow { listId: string; ownerId: string; name: string; isInbox?: boolean; mailName?: string; createdAt: string }
/** Routes a list address to its list. `name` is the part before the @. */
export interface MailboxRow { name: string; listId: string }
export interface MemberRow { userId: string; listId: string; role: 'OWNER' | 'MEMBER'; folderId?: string }
/** A file kept on an item. The bytes are in S3 under `attachments/<itemId>/<attachmentId>`. */
export interface AttachmentRow { attachmentId: string; name: string; contentType: string; size: number; createdAt: string }
export interface ItemRow {
  listId: string;
  /** Items: the item id. Subitems: `${itemId}#${subitemId}`. */
  itemId: string;
  parentId?: string;
  title: string;
  notes?: string;
  status: Status;
  dueDate?: string;
  criticality?: Criticality;
  recurringId?: string;
  /** At most 10; absent when there are none. */
  attachments?: AttachmentRow[];
  createdAt: string;
  completedAt?: string;
}
