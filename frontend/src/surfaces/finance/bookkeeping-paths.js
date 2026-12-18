// The addresses of the records a row of the Bookkeeping table opens. A posted
// transaction is /bookkeeping/transactions/<id>; a statement line that has no
// transaction is named by its statement month and its bank key. A forwarded
// invoice has its own address in invoice-record.js.
const decoded = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return "";
  }
};

export const transactionPath = (id) => `/bookkeeping/transactions/${encodeURIComponent(id)}`;
/** The transaction a /bookkeeping/transactions/<id> address names, or "". */
export function transactionIdOf(pathname) {
  const match = /^\/bookkeeping\/transactions\/([^/]+)\/?$/.exec(String(pathname || ""));
  return match ? decoded(match[1]) : "";
}

export const statementLinePath = (period, bankKey) => `/bookkeeping/statement-lines/${encodeURIComponent(period)}/${encodeURIComponent(bankKey)}`;
/** The statement line a /bookkeeping/statement-lines/<month>/<key> address names, or null. */
export function statementLineOf(pathname) {
  const match = /^\/bookkeeping\/statement-lines\/(\d{4}-(?:0[1-9]|1[0-2]))\/([^/]+)\/?$/.exec(String(pathname || ""));
  const bankKey = match ? decoded(match[2]) : "";
  return bankKey ? { period: match[1], bankKey } : null;
}
