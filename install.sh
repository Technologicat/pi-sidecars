#!/usr/bin/env bash
# install.sh — link this repo's pi extensions into ~/.pi/agent/extensions/, and seed configs.
#
# pi loads extension files straight from ~/.pi/agent/extensions/ at process startup, so "install" is
# one symlink per file and nothing else: no build, no package manager, no copy that could drift from
# the repo. Same shape as pi-xray's bin/ symlinks into ~/.pi/agent/bin/.
#
# Idempotent, and it never overwrites. A regular file already sitting at a link target is either the
# same thing installed a different way, or a local edit someone made in a hurry - both deserve a look
# before they are lost, so we report and move on.

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_DIR="${HOME}/.pi/agent/extensions"
CONFIG_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/pi-sidecars"

mkdir -p "${EXT_DIR}"

linked=0
kept=0
for src in "${REPO}"/extensions/*.ts; do
    name="$(basename "${src}")"
    dest="${EXT_DIR}/${name}"
    if [ -L "${dest}" ]; then
        current="$(readlink -f "${dest}")"
        if [ "${current}" = "$(readlink -f "${src}")" ]; then
            echo "ok       ${name} (already linked)"
        else
            echo "replaced ${name} -> was ${current}"
            ln -sfn "${src}" "${dest}"
            linked=$((linked + 1))
        fi
    elif [ -e "${dest}" ]; then
        echo "SKIPPED  ${name}: a regular file is already at ${dest}"
        echo "         Compare it with ${src}, then move it aside and re-run if the repo wins."
        kept=$((kept + 1))
    else
        ln -s "${src}" "${dest}"
        echo "linked   ${name}"
        linked=$((linked + 1))
    fi
done

# Configs are per-machine and personal, so they are seeded, never overwritten: an existing file may
# hold someone's timezone.
mkdir -p "${CONFIG_DIR}"
for example in "${REPO}"/config/*.example; do
    [ -e "${example}" ] || continue
    # Strip the suffix from the *basename*: `${example%.example}` on the full path would hand back
    # an absolute path, which then concatenates with CONFIG_DIR into nonsense.
    target="${CONFIG_DIR}/$(basename "${example}")"
    target="${target%.example}"
    if [ -e "${target}" ]; then
        echo "ok       $(basename "${target}") (left as is)"
    else
        cp "${example}" "${target}"
        echo "seeded   ${target} - edit it, it is yours"
    fi
done

echo
echo "pi reads extensions at startup, so a running pi will not pick these up until you restart it."
echo "(/reload is not enough - see pi's docs/extensions.md.)"
[ "${kept}" -gt 0 ] && exit 1 || exit 0
