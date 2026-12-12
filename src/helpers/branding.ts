import { Context } from 'hono';
import branding from '../../branding.json';
import { experimentCheck, Experiment } from '../experiments';

type ActivityIcon = {
  default: string;
  [key: string]: string;
};

export type Branding = {
  name: string;
  domains: string[];
  provider: string;
  favicon: string;
  redirect: string;
  default?: boolean;
  color?: string;
  /** Discord custom emoji ID shown with the branding name in component embeds */
  emojiId?: string;
  activityIcons?: ActivityIcon | ActivityIcon[];
};

const ZONES = branding.zones as Branding[];
const DEFAULT_BRANDING = ZONES.find(zone => zone.default) ?? ZONES[0];
const DOMAIN_TO_BRANDING = new Map<string, Branding>();
for (const zone of ZONES) {
  for (const domain of zone.domains) {
    if (!DOMAIN_TO_BRANDING.has(domain)) {
      DOMAIN_TO_BRANDING.set(domain, zone);
    }
  }
}

export const getBranding = (c: Context | Request): Branding => {
  try {
    const url = new URL(c instanceof Request ? c.url : c.req.url);
    // get domain name, without subdomains
    const domain = url.hostname.split('.').slice(-2).join('.');
    const baseBranding = DOMAIN_TO_BRANDING.get(domain) ?? DEFAULT_BRANDING;

    if (experimentCheck(Experiment.ENABLE_CUSTOM_BRANDING)) {
      const customName = url.searchParams.get('brandingName');
      const customIcon = url.searchParams.get('brandingIcon');
      const customRedirect = url.searchParams.get('brandingRedirectUrl');
      if (customName || customIcon || customRedirect) {
        const result: Branding = { ...baseBranding };
        if (customName) {
          result.name = customName;
        }
        if (customIcon) {
          result.activityIcons = {
            default: decodeURIComponent(customIcon)
          };
        }
        if (customRedirect) {
          result.redirect = decodeURIComponent(customRedirect);
        }
        return result;
      }
    }

    return baseBranding;
  } catch (_e) {
    return DEFAULT_BRANDING;
  }
};
