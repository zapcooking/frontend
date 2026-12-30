/** On its own, because the cron worker uses it too and should stay small. */

/** The plain and www versions of a hostname are the same blog. */
export const siteOf = (host: string) => (/^www\..+\./.test(host) ? host.slice(4) : host);
