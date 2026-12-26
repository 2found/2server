// The links of isolated Apps, as scripts/app-networks.py wants them. Part of
// `2srv doctor` and the read-only key; left out of the weekly message, whose
// script has no room for it.
export const networkLinkCheck = `
@check('network-link')
def network_link(ctx):
    path = ROOT + '/security/networks.json'
    wanted = load(path) if os.path.isfile(path) else {}
    if not wanted:
        return False
    present = set(ctx.run(['docker', 'ps', '-a', '--format', '{{.Names}}'], 10).split())
    for network, entry in sorted(wanted.items()):
        for name in entry['containers']:
            if name in present and network in json.loads(ctx.run(['docker', 'inspect', '--format', '{{json .NetworkSettings.Networks}}', name], 10)):
                continue
            ctx.finding('network-link', 'critical', '%s (%s)' % (entry['app'], name),
                        '%s is not attached to the network of %s' % (name, entry['app']) if name in present
                        else '%s, which %s connects to, does not exist' % (name, entry['app']),
                        '2srv app %s restart --apply' % entry['app'])
`;
