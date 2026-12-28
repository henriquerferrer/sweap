# private-names.lib.sh — the names list that no-private-names.sh and the
# pre-push hook both read. Sourced, never run. The list lives outside the repo
# (SWEAP_PRIVATE_NAMES, default ~/.config/sweap/private-names, one extended
# regex per line), because listing the names here would publish them.
# shellcheck shell=bash

list="${SWEAP_PRIVATE_NAMES:-$HOME/.config/sweap/private-names}"

# names_list_ok: true when the list can be trusted to match. Every way it can't
# fails closed, because each one used to fail open:
# - missing or empty: nothing to match against;
# - a blank line matches every text, and a trailing space or CR silently
#   disables its name (`name ` never matches `name.`);
# - a pattern grep -E can't compile makes grep exit 2 with no output, which
#   reads as "no name found".
names_list_ok() {
  if [ ! -s "$list" ]; then
    echo "no-private-names: $list is missing or empty, so this push or post can't be checked. Create it, one name per line." >&2
    return 1
  fi
  if grep -qE '^[[:space:]]*$|[[:space:]]$' "$list"; then
    echo "no-private-names: $list has a blank line or trailing whitespace (a CR counts). A blank line matches everything and trailing whitespace disables its name. Fix the list." >&2
    return 1
  fi
  local s=0
  grep -qE -f "$list" </dev/null 2>/dev/null || s=$?
  if [ "$s" -gt 1 ]; then
    echo "no-private-names: $list has a pattern grep -E can't read, so no name would match. Fix the list." >&2
    return 1
  fi
}
