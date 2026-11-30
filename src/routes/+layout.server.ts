import { env } from '$env/dynamic/public';
import type { LayoutServerLoad } from './$types';

export const ssr = true;

export const load: LayoutServerLoad = async () => {
  // Pass PUBLIC_MEMBERSHIP_ENABLED to client for UI gating
  return {
    membershipEnabled: env.PUBLIC_MEMBERSHIP_ENABLED || 'false',
    // "Get the app" banner: off unless PUBLIC_APP_BANNER_ENABLED is 'true'.
    // Read per request, so the banner can be switched off without a revert.
    appBannerEnabled: env.PUBLIC_APP_BANNER_ENABLED || 'false'
  };
};
