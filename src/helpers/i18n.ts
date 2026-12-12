import i18next, { type TFunction } from 'i18next';
import icu from 'i18next-icu';
import translationResources from '../../i18n/resources';
import { normalizeLanguage } from './language';

let initPromise: Promise<void> | null = null;

/** Initializes i18next + ICU once per isolate instead of re-loading all locales per request. */
export function ensureI18nInitialized(): Promise<void> {
  if (i18next.isInitialized) {
    return Promise.resolve();
  }
  if (!initPromise) {
    initPromise = i18next
      .use(icu)
      .init({
        lng: 'en',
        resources: translationResources,
        fallbackLng: 'en'
      })
      .then(() => undefined)
      .catch(err => {
        initPromise = null;
        throw err;
      });
  }
  return initPromise;
}

/** Ensures i18next is initialized once and switched to `language` (no-op when already active). */
export async function ensureI18nLanguage(language: string | undefined): Promise<string> {
  const lng = normalizeLanguage(language ?? 'en') || 'en';
  await ensureI18nInitialized();
  if (i18next.language !== lng) {
    await i18next.changeLanguage(lng);
  }
  return lng;
}

/** Returns a locale-bound translator without mutating global `i18next.language`. */
export async function getFixedTranslator(language: string | undefined): Promise<TFunction> {
  const lng = normalizeLanguage(language ?? 'en') || 'en';
  await ensureI18nInitialized();
  return i18next.getFixedT(lng);
}
