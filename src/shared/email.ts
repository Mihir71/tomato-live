// Render's free plan blocks the usual mail ports, so emails go out as normal web requests.
const EMAIL_API_URL = 'https://api.brevo.com/v3/smtp/email';
const SENDER_NAME = 'Tomato Live';
const TIME_LIMIT_MS = 10_000;

export type EmailService = { apiKey: string; sender: string };
type Email = { recipient: string; subject: string; text: string };

export async function sendEmail({ apiKey, sender }: EmailService, { recipient, subject, text }: Email): Promise<void> {
  const response = await fetch(EMAIL_API_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'api-key': apiKey },
    body: JSON.stringify({
      sender: { name: SENDER_NAME, email: sender },
      to: [{ email: recipient }],
      subject,
      textContent: text,
    }),
    signal: AbortSignal.timeout(TIME_LIMIT_MS),
  });
  // Only the status: the rest of the answer could repeat the address, and errors are logged.
  if (!response.ok) throw new Error(`The email service answered with status ${response.status}`);
}
