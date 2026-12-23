/**
 * Every proxied request gets an `x-client-transaction-id`. These GraphQL operations
 * fail without one, so for them generation failure is fatal for the attempt: it is
 * retried (with a freshly fetched x.com home page) instead of being sent without the
 * header. Every other path fails open and is sent without it.
 */
const TRANSACTION_ID_REQUIRED_QUERIES: string[] = ['SearchTimeline'];

export function requiresTransactionId(apiUrl: string): boolean {
  const url = new URL(apiUrl);

  if (url.pathname.includes('/graphql/')) {
    const query = url.pathname.split('/').pop();
    return TRANSACTION_ID_REQUIRED_QUERIES.some(endpoint => endpoint === query);
  }

  return false;
}
