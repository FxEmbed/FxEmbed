import i18next from 'i18next';
import {
  isTombstone,
  stripTombstones,
  tombstoneMessageForReason as tombstoneMessageForReasonCore
} from '@fxembed/atmosphere/helpers';
import { getFixedTranslator } from './i18n';
import type { APITombstoneReason, APIStatusTombstone } from '../realms/api/schemas';

export { isTombstone, stripTombstones };

/** User-facing message for API `reason` (i18n when available). */
export const tombstoneMessageForReason = (reason: APITombstoneReason): string =>
  tombstoneMessageForReasonCore(reason, key => (i18next.exists(key) ? i18next.t(key) : key));

/** Returns a tombstone with `message` localized for `language` (fallback `en`). */
export async function withLocalizedTombstoneMessage(
  t: APIStatusTombstone,
  language: string | undefined
): Promise<APIStatusTombstone> {
  const tr = await getFixedTranslator(language);
  return {
    ...t,
    message: tombstoneMessageForReasonCore(t.reason, key => (i18next.exists(key) ? tr(key) : key))
  };
}

/** For embed/activity: localized line for a tombstone `reason` in the request target language (fallback `en`). */
export async function getLocalizedTombstoneLine(
  reason: APITombstoneReason,
  language: string | undefined
): Promise<string> {
  const tr = await getFixedTranslator(language);
  return tombstoneMessageForReasonCore(reason, key => (i18next.exists(key) ? tr(key) : key));
}
