// The VM program that keeps the networks of isolated Apps (scripts/app-networks.py).
export const networksProgram = '/opt/2server/security/app-networks.py';
// For a script that recreates the edge or a service: Compose drops the networks
// it does not know. It never fails that step; the start hook runs it too, and
// doctor reports a link that stays missing.
export const reattachNetworks = `if [ -f ${networksProgram} ]; then python3 ${networksProgram} || echo 'warning: a network of an isolated App was not restored; run 2srv doctor' >&2; fi`;
