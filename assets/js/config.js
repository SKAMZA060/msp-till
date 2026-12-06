/*
 * Where this till talks to, and who it claims to be.
 *
 * The till is a static site. It has no server of its own, so the Hub's address cannot be
 * discovered at runtime - it has to be written down here, once, per deployment. Editing this
 * file is the whole of the configuration; nothing needs rebuilding.
 *
 * Same-site, not same-origin: wms-till.myspazapos.co.za calling wms.myspazapos.co.za is a
 * different origin (so it needs CORS) but the same site (so SameSite=Lax cookies still travel).
 * That is the arrangement the Hub's session cookie has always relied on.
 */
window.TILL_CONFIG = {
    /*
     * The Hub. Any of its hosts can answer, because the /api/ routes this till uses are not
     * surface-scoped - wms. is chosen because a till is a warehouse-family product.
     *
     * Must match the scheme the browser is on: a page served over HTTPS cannot call HTTP.
     */
    apiBase: 'https://wms.myspazapos.co.za',

    /*
     * Where to send someone who is not signed in. The till cannot render a login form of its
     * own: the password lives in the Hub, and asking for it here would be a second, weaker
     * credential path. So it points at the real one and comes back.
     */
    loginUrl: 'https://wms.myspazapos.co.za/login',

    /* Shown in the Hub's terminal list, so an operator can tell one till from another. */
    appVersion: 'till-web-1.0.0',

    /* How often to check in. The Hub marks a till offline after 180s by default; three missed
       beats is a real outage rather than a slow minute. */
    heartbeatSeconds: 60
};
