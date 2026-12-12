// Search by words, for the one kind of question search by meaning handles
// badly: exact codes such as "TN-1050" or "CL-2208". An embedding model
// sees a code as a few odd word pieces, so "TN-1050" and "TN-1060" look
// almost the same to it, while to a customer they are different products.
//
// Measured 2026-12-12 with bge-m3 (npm run eval:retrieval): search by
// meaning already found all three product-code rules (CL-2208, TN-1050,
// PP-500) at rank 1, so hybrid search added nothing and is NOT wired into
// search_sales_policy. It stays here for the eval, so the question can be
// asked again when codes that look alike (TN-1050 and TN-1060) are added.
//
// No imports, so the Node eval script can use it too.

// Product-code-like tokens: letters, an optional hyphen, then 2 or more
// digits, such as TN-1050, CL-2208, PP-500 or A4X99.
export function codesIn(text: string): string[] {
  const found = text.match(/\b[A-Za-z]{1,5}-?\d{2,}[A-Za-z0-9]*\b/g) ?? [];
  return [...new Set(found.map((code) => code.toUpperCase()))];
}

// Does a passage contain one of the codes, as a whole token?
export function mentionsCode(content: string, codes: string[]): boolean {
  return codesIn(content).some((code) => codes.includes(code));
}
