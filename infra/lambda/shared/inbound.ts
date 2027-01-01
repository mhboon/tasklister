import type { SESMail, SESReceipt } from 'aws-lambda';
import addressparser from 'nodemailer/lib/addressparser';
import { TITLE_MAX, isUrlOnly } from './share-format';
import { NOTES_MAX } from './validate';

/** Plain ASCII, no quoted local part or [1.2.3.4]: what every mail program reads the same way. */
const PLAIN_ADDRESS = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@(?:[a-z0-9-]+\.)+[a-z0-9-]+$/i;

/**
 * The one address in an address header, lowercased: `Jane <Jane@Example.com>` → `jane@example.com`.
 * The result decides who a mail is from, so anything another program (SES, for its DMARC check)
 * might read differently gives null: several addresses, a group, unusual or broken syntax, or
 * a second address in the display name or a comment.
 */
export function parseAddress(value: string | undefined): string | null {
  if (!value) return null;
  const line = value.replace(/\r?\n(?=[ \t])/g, '').trim(); // undo header folding
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(line)) return null;
  const entries = addressparser(line);
  const address = entries.length === 1 ? entries[0].address : undefined;
  // Tested before lowercasing, which turns some non-ASCII letters into ASCII ones.
  if (!address || !PLAIN_ADDRESS.test(address)) return null;

  const addr = address.toLowerCase();
  const text = line.toLowerCase();
  // The parser forgives some mistakes; only `name <address>`, `address` and `address (comment)` are accepted.
  if (!text.endsWith(`<${addr}>`) && text !== addr && !text.startsWith(`${addr} (`)) return null;
  // Any other address in the text, `Jane @ Work` aside ('...' is how some programs quote an address).
  const others = (text.match(/[^\s<>()",;:]+@[^\s<>()",;:]+/g) ?? []).filter((t) => t.replace(/^'+|'+$/g, '') !== addr);
  return others.length ? null : addr;
}

const named = (name: string) => (h: { name: string }) => h.name.trim().toLowerCase() === name;

/** SES writes the domain it checked DMARC for in its own Authentication-Results, above any the sender put in. */
function dmarcCheckedOther(headers: SESMail['headers'], address: string): boolean {
  const results = headers.find(named('authentication-results'))?.value ?? '';
  if (!/^\s*amazonses\.com\s*;/i.test(results)) return false;
  const domain = address.slice(address.lastIndexOf('@') + 1);
  const checked = [...results.matchAll(/\bheader\.from=([^\s;]+)/gi)].map((m) => m[1].toLowerCase());
  return checked.some((d) => domain !== d && !domain.endsWith(`.${d}`));
}

/**
 * Who a mail is from according to the SES event: the address in its only From header, which is the
 * one DMARC covers. Null when there is any doubt. SES cuts the headers off at 10 KB, so with
 * `headersTruncated` a second From header can go unseen here; `rawSender` settles that.
 */
export function eventSender(mail: SESMail): string | null {
  const headers = mail.headers ?? [];
  const from = headers.filter(named('from')).map((h) => h.value);
  if (!from.length && mail.headersTruncated) from.push((mail.commonHeaders?.from ?? []).join(', '));
  const address = from.length === 1 ? parseAddress(from[0]) : null;
  return address && !dmarcCheckedOther(headers, address) ? address : null;
}

/** The same from the stored message itself, whose headers are complete (mailparser's `headerLines`). */
export function rawSender(headerLines: readonly { key: string; line: string }[]): string | null {
  const from = headerLines.filter((h) => h.key === 'from');
  return from.length === 1 ? parseAddress(from[0].line.slice(from[0].line.indexOf(':') + 1)) : null;
}

/** The part before the @ of an address at our mail domain; null for any other domain. */
export function localPartAt(address: string, domain: string): string | null {
  const addr = parseAddress(address);
  if (!addr) return null;
  const at = addr.lastIndexOf('@');
  return addr.slice(at + 1) === domain.toLowerCase() ? addr.slice(0, at) : null;
}

/**
 * The mail is genuine: the sender's domain passes DMARC (which ties the visible
 * From address to a passing SPF or DKIM check) and spam and virus scans did not
 * fail. Passing SPF/DKIM alone is not enough: it can be for the attacker's own domain.
 */
export function isAuthentic(r: Pick<SESReceipt, 'dmarcVerdict' | 'spamVerdict' | 'virusVerdict'>): boolean {
  return r.dmarcVerdict?.status === 'PASS' && r.spamVerdict?.status !== 'FAIL' && r.virusVerdict?.status !== 'FAIL';
}

const PREFIX = /^\s*(?:(?:fwd?|re)\s*:\s*)+/i;

export function cleanSubject(subject: string | undefined): string {
  return (subject ?? '').replace(PREFIX, '').replace(/\s+/g, ' ').trim();
}

function cut(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Title and notes for an email: the subject (without Fwd:/Re:) is the title and
 * the plain-text body, without a trailing signature, is the notes. With no
 * subject the first line of the body is the title.
 */
export function buildItemText(subject: string | undefined, body: string | undefined): { title: string; notes: string } {
  let text = (body ?? '').replace(/\r\n?/g, '\n');
  const sig = /^-- ?$/m.exec(text);
  if (sig) text = text.slice(0, sig.index);
  text = text.trim();

  let title = cleanSubject(subject);
  if (!title) {
    const [first, ...rest] = text.split('\n');
    title = first.trim();
    text = rest.join('\n').trim();
  }
  return { title: cut(title, TITLE_MAX), notes: cut(text, NOTES_MAX) };
}

/** A link on its own, with nothing else to say about it: worth looking up. */
export const needsLookup = (title: string, notes: string): boolean => !notes.trim() && isUrlOnly(title);

/** What of a mail's attachments is kept: PDFs that are really PDFs, within the size limit, as many as an item can hold. */
export function pickPdfAttachments<T extends { contentType?: string; content?: Buffer; filename?: string }>(
  attachments: T[] | undefined,
  max: number,
  maxBytes: number
): { name: string; data: Buffer }[] {
  const out: { name: string; data: Buffer }[] = [];
  for (const a of attachments ?? []) {
    if (out.length >= max) break;
    const data = a.content;
    if (a.contentType?.toLowerCase() !== 'application/pdf' || !data?.length || data.length > maxBytes) continue;
    if (data.subarray(0, 5).toString('latin1') !== '%PDF-') continue;
    out.push({ name: a.filename || 'attachment.pdf', data });
  }
  return out;
}
