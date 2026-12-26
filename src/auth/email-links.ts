import { createHash, randomBytes } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { Pool } from 'pg';
import type { Config } from '../config.ts';
import { sendEmail, type EmailService } from '../shared/email.ts';
import { AppError } from '../shared/errors.ts';
import { DEMO_EMAIL_ENDING } from './demo-accounts.ts';

const TOKEN_BYTES = 32;
// So nobody can fill a stranger's inbox.
const MINUTES_BETWEEN_EMAILS = 5;

type Purpose = 'confirm' | 'reset';
type Account = { id: string; email: string };

const LINKS: Record<Purpose, { hours: number; subject: string; request: string }> = {
  confirm: {
    hours: 24,
    subject: 'Confirm your email for Tomato Live',
    request: 'Someone signed up for Tomato Live with this email address. If it was you, open this link to confirm it:',
  },
  reset: {
    hours: 1,
    subject: 'Choose a new password for Tomato Live',
    request: 'Someone asked for a new password for your Tomato Live account. If it was you, open this link to choose one:',
  },
};

// Sends a link that works once. Nobody waits for it: a slower answer would reveal that an account exists.
export type SendLink = (account: Account, purpose: Purpose) => void;

// Returns null when this server has no email service. Then nobody has to confirm an email address.
export function createLinkSender(
  config: Pick<Config, 'EMAIL_API_KEY' | 'EMAIL_SENDER' | 'WEB_URL'>,
  pool: Pool,
  log: FastifyBaseLogger,
): SendLink | null {
  const { EMAIL_API_KEY: apiKey, EMAIL_SENDER: sender, WEB_URL: webUrl } = config;
  if (!apiKey || !sender || !webUrl) return null;
  return (account, purpose) => {
    if (account.email.endsWith(DEMO_EMAIL_ENDING)) return;
    sendLink(pool, { apiKey, sender }, webUrl, account, purpose).catch((error: Error) => {
      log.error(`An email was not sent: ${error.message}`);
    });
  };
}

// Does nothing if this person got such an email only a few minutes ago.
async function sendLink(pool: Pool, service: EmailService, webUrl: string, account: Account, purpose: Purpose): Promise<void> {
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  const { rowCount } = await pool.query(
    `INSERT INTO email_links (user_id, purpose, token_hash) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, purpose) DO UPDATE SET token_hash = EXCLUDED.token_hash, sent_at = now()
     WHERE email_links.sent_at < now() - make_interval(mins => $4)`,
    [account.id, purpose, hashToken(token), MINUTES_BETWEEN_EMAILS],
  );
  if (rowCount === 0) return;

  const { hours, subject, request } = LINKS[purpose];
  // Browsers never send the part after # to a server, so the link does not end up in anybody's log.
  const link = new URL(`#/${purpose}/${token}`, webUrl);
  const text = `${request}\n\n${link}\n\nIt works once, for ${hours} hour${hours === 1 ? '' : 's'}. If it was not you, ignore this email.`;
  try {
    await sendEmail(service, { recipient: account.email, subject, text });
  } catch (error) {
    // Without this, the person would have to wait before they can ask again, for a link they never got.
    await pool.query('DELETE FROM email_links WHERE token_hash = $1', [hashToken(token)]);
    throw error;
  }
}

// Uses up the link and does what it is for. Either link proves that the address belongs to this person.
// It is one statement, so a link that is opened twice at the same moment works only once.
export async function applyLink(
  pool: Pool,
  token: string,
  purpose: Purpose,
  newPasswordHash: string | null = null,
): Promise<{ waitsForApproval: boolean }> {
  const { rows } = await pool.query<{ waits_for_approval: boolean }>(
    `WITH used_link AS (
       DELETE FROM email_links
       WHERE token_hash = $1 AND purpose = $2 AND sent_at > now() - make_interval(hours => $3)
       RETURNING user_id
     )
     UPDATE users SET waits_for_email = false, password_hash = coalesce($4, password_hash)
     FROM used_link WHERE users.id = used_link.user_id
     RETURNING users.waits_for_approval`,
    [hashToken(token), purpose, LINKS[purpose].hours, newPasswordHash],
  );
  if (!rows[0]) throw new AppError(410, 'LINK_NOT_VALID', 'This link was already used, or it has run out');
  return { waitsForApproval: rows[0].waits_for_approval };
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
