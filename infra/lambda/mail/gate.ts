import type { SESEvent } from 'aws-lambda';
import { eventSender, isAuthentic } from '../shared/inbound';
import { extractClaimCode, findLiveClaim, verifyClaim } from '../shared/senders';
import { resolveMail, takeMailAllowance } from '../shared/mail-resolve';

type Disposition = { disposition: 'CONTINUE' | 'STOP_RULE_SET' };
const STOP: Disposition = { disposition: 'STOP_RULE_SET' };

/** One line per mail: the decision and a reason code, never addresses or content. */
function decide(d: Disposition, reason: string): Disposition {
  console.log(JSON.stringify({ mailGate: d.disposition === 'CONTINUE' ? 'accept' : 'drop', reason }));
  return d;
}

/**
 * Runs first, while SES holds the mail, and decides whether anything is
 * kept. Stopping the rule set drops the mail with no bounce and no reply,
 * so a sender can never tell which of the many reasons applied.
 */
export async function handler(event: SESEvent): Promise<Disposition> {
  try {
    const message = event.Records[0].ses;
    const domain = process.env.MAIL_DOMAIN;
    if (!domain) return decide(STOP, 'no-domain-config');
    if (!isAuthentic(message.receipt)) return decide(STOP, 'not-authentic');
    // DMARC is evaluated for the visible From address, so that is the identity we trust.
    const from = eventSender(message.mail);
    if (!from) return decide(STOP, 'unclear-sender');
    // A mail that proves an extra sender address is used up here and creates no item.
    const code = extractClaimCode(message.mail.commonHeaders?.subject);
    if (code && message.mail.headersTruncated) {
      // Not all headers are visible here, so the processor verifies it against the whole message.
      const claim = await findLiveClaim(code, from);
      if (claim) return (await takeMailAllowance(claim.userId)) ? decide({ disposition: 'CONTINUE' }, 'claim') : decide(STOP, 'rate-limited');
    } else if (code && (await verifyClaim(code, from))) {
      return decide(STOP, 'sender-verified');
    }
    const target = await resolveMail(from, message.receipt.recipients, domain);
    if (!target) return decide(STOP, 'no-target');
    if (!(await takeMailAllowance(target.userId))) return decide(STOP, 'rate-limited');
    return decide({ disposition: 'CONTINUE' }, 'ok');
  } catch (e) {
    console.error('mail gate', e); // fail closed, and quietly
    return decide(STOP, 'error');
  }
}
