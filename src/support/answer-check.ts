// The AI may repeat our sentences and add these words, nothing else. None of them can say anything about an order,
// not even together. With a list of forbidden words, there would always be one that we forgot.
const POLITE_WORDS = new Set(
  (
    'hi hello hey thanks thank you your for patience waiting asking question message ' +
    'sorry apologies apologize apologise we i m re am are really very so truly sincerely the this that about and ' +
    'inconvenience wait understand frustrating appreciate please know happy to help again'
  ).split(' '),
);

// True if the answer holds at least one of the allowed sentences, and otherwise only polite words.
export function isTrueAnswer(answer: string, allowedSentences: string[]): boolean {
  // Every allowed sentence becomes a dot. The answer itself has no dots left, because simplify removes them.
  let rest = simplify(answer);
  for (const sentence of allowedSentences) rest = rest.replaceAll(simplify(sentence), ' . ');
  const words = rest.trim().split(' ');
  return words.includes('.') && words.every((word) => word === '.' || POLITE_WORDS.has(word));
}

// Lowercase words with one space around each, so capitals and punctuation make no difference.
// Digits and letters of every language stay, so nothing can hide from the check.
function simplify(text: string): string {
  return ` ${text.toLowerCase().replace(/[\s.,!?;:'"’()-]+/g, ' ').trim()} `;
}
