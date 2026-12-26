// Doctor checks on what a server keeps and holds, run as part of doctor-probe.ts
// (same Python module, same rules: read-only, no secret). A lock's token and the
// files of a release are never opened.
import { edgeLeftover, edgeReleaseName, minAgeSeconds, retained } from '../../control/infrastructure/retention';

// The weekly message sends this program too and has a size limit: keep it short.
export const retentionChecks = `
KEEP = json.loads('${JSON.stringify(retained)}')
# Templates add functions that yield (path, subject, keep) for releases no \`current\` names.
RETAINED = []
` + String.raw`
def open_move():
    try:
        return not load(ROOT + '/control/move.json').get('closedAt')
    except FileNotFoundError:
        return False
    except (OSError, ValueError, AttributeError):
        return True

def retained_directories(ctx):
    yield ROOT + '/control/revisions', 'control', KEEP['control']
    yield ROOT + '/edge/releases', 'edge', KEEP['edge']
    for app in listing(ROOT + '/apps'):
        yield '%s/apps/%s/releases' % (ROOT, app), app, KEEP['app']
    # Only the shared engine's releases are cleaned up.
    for app in listing(ROOT + '/extensions'):
        if os.path.isfile('%s/extensions/%s/current/extension.json' % (ROOT, app)):
            yield '%s/extensions/%s/releases' % (ROOT, app), app, KEEP['extension']
    for rows in RETAINED:
        yield from rows(ctx)

@check('retention')
def retention(ctx):
    # Nothing is removed while a move is open.
    if open_move():
        return False
    for path, subject, keep in retained_directories(ctx):
        count = 0
        try:
            for name in listing(path):
                if re.fullmatch(${JSON.stringify(`${edgeReleaseName}|${edgeLeftover}`)}, name):
                    count += ctx.now - os.lstat(path + '/' + name).st_ctime >= ${minAgeSeconds}
        except NotADirectoryError:
            continue
        except OSError:
            ctx.unchecked('retention', 'could not list ' + path)
        if count > 3 * keep:
            ctx.finding('retention', 'warning' if count > 10 * keep else 'info', subject,
                        '%s holds %d old entries; a cleanup keeps about %d' % (path, count, keep), 'docs/doctor.md#retention')

@check('lock')
def held_lock(ctx):
    gate = ROOT + '/control/lock'
    scoped = os.path.lexists(gate + '/scoped')
    for folder in [gate + '/' + n for n in listing(gate) if n != 'scoped'] if scoped else [gate] * os.path.isdir(gate):
        meta, resources = {}, ['server']
        try:
            since = os.stat(folder).st_mtime
            meta = dict(load(folder + '/metadata.json'))
            since = datetime.fromisoformat(str(meta['createdAt']).replace('Z', '+00:00')).timestamp()
            resources = load(folder + '/resources.json')
        except FileNotFoundError:
            if not os.path.isdir(folder):
                continue
        except (OSError, ValueError, KeyError, TypeError):
            pass
        if ctx.now - since > 3600:
            operation = str(meta.get('operation') or 'an unknown command')
            ctx.finding('lock-held', 'warning', ', '.join(map(str, resources)), 'locked since %s by %s@%s (%s); other changes to it are refused'
                        % (datetime.fromtimestamp(since, timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'), meta.get('operator', '?'), meta.get('host', '?'), operation),
                        '2srv server move status' if operation.startswith('server move') and open_move() else '2srv server lock')
`;
