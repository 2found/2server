// The client certificate of Authenticated Origin Pulls: once it expires the edge
// refuses Cloudflare. Run as part of doctor-probe.ts, and sent with the weekly
// message, which has a size limit: keep it short. Only the public file is read.
export const originPullCheck = `
@check('origin-pull')
def origin_pull(ctx):
    edge = ROOT + '/edge/current'
    names = [n for n in listing(edge + '/tls') if os.path.isfile('%s/tls/%s/client.pem' % (edge, n)) and os.path.isfile('%s/sites/%s.caddy' % (edge, n))]
    for name in names:
        out = ctx.run(['openssl', 'x509', '-noout', '-enddate', '-in', '%s/tls/%s/client.pem' % (edge, name)], 10)
        days = (timegm(time.strptime(out.strip().partition('=')[2], '%b %d %H:%M:%S %Y %Z')) - ctx.now) / 86400
        if days < CERT_WARNING_DAYS:
            ctx.finding('origin-pull-expiry', 'critical' if days < CERT_CRITICAL_DAYS else 'warning', name,
                        'the origin refuses Cloudflare when the client certificate of %s expires, in %d day(s)' % (name, max(days, 0)),
                        '2srv deploy -f DOMAIN_FILE --apply')
    return bool(names)
`;
