export function isValidGbNhs(candidate) {
  if (typeof candidate !== 'string') return false;
  if (!/^(?:\d{10}|\d{3} \d{3} \d{4}|\d{3}-\d{3}-\d{4})$/.test(candidate)) return false;

  const digits = candidate.replace(/[ -]/g, '');
  if (/^(\d)\1+$/.test(digits)) return false;

  let sum = 0;
  for (let i = 0; i < 9; i++) sum += (digits.charCodeAt(i) - 48) * (10 - i);
  const check = 11 - (sum % 11);
  // A check of 10 never equals a single digit, so those numbers are rejected.
  return digits.charCodeAt(9) - 48 === (check === 11 ? 0 : check);
}

// One in eleven 10-digit numbers passes the check digit, and Unix timestamps
// and order numbers are often 10 digits. Ungrouped digits therefore need "NHS"
// just before them. The boundaries keep it from matching inside a longer
// number, such as a card or an international phone number.
const NHS_RE = /(?<![A-Za-z0-9+-])(?<!\d[ -])(\d{3} \d{3} \d{4}|\d{3}-\d{3}-\d{4}|(?<=\bNHS\b[^\d\n]{0,20})\d{10})(?![A-Za-z0-9-])(?![ -]\d)/gi;

export const gbNhsValidator = Object.freeze({
  id: 'gb-nhs',
  label: 'UK NHS Number',
  category: 'national-id',
  country: 'GB',
  detect(text) {
    const results = [];
    for (const match of String(text || '').matchAll(NHS_RE)) {
      const value = match[1];
      if (!isValidGbNhs(value)) continue;
      results.push({
        start: match.index,
        end: match.index + value.length,
        value,
        id: 'gb-nhs',
        label: 'UK NHS Number',
        category: 'national-id',
        country: 'GB',
        confidence: 0.9
      });
    }
    return results;
  }
});

export default gbNhsValidator;
