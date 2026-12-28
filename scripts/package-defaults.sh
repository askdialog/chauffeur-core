#!/usr/bin/env bash
# Sourced before compiling the desktop daemon. A malformed default prevents every launch.
[[ ${CHAUFFEUR_RELEASE_CHANNEL:-core} == core ]] || return 0
if [[ -n ${CHAUFFEUR_DEFAULTS_FILE:-} ]]; then
  CHAUFFEUR_DEFAULTS=$(cat "$CHAUFFEUR_DEFAULTS_FILE")
fi
if [[ -n ${CHAUFFEUR_DEFAULTS:-} ]]; then
  export CHAUFFEUR_DEFAULTS
  for python in python3 python3.14 python3.13 python3.12 python3.11; do
    if "$python" -c 'import tomllib' 2>/dev/null; then break; fi
    python=
  done
  [[ -n $python ]] || { echo "Checking Core defaults requires Python 3.11 or later." >&2; exit 1; }
  "$python" - <<'PY'
import os
import tomllib
from urllib.parse import urlsplit

try:
    settings = tomllib.loads(os.environ["CHAUFFEUR_DEFAULTS"])
    fields = {"mobile": {"relay": str, "google_access": bool},
              "office": {"google_client_id": str, "google_client_secret": str, "google_hosted_domain": str}}
    for section, values in settings.items():
        if section not in fields or not isinstance(values, dict):
            raise ValueError
        for key, value in values.items():
            if type(value) is not fields[section].get(key):
                raise ValueError
    mobile = settings.get("mobile", {})
    office = settings.get("office", {})
    if mobile.get("relay") or mobile.get("google_access"):
        url = urlsplit(mobile.get("relay", ""))
        if (url.scheme != "wss" or not url.hostname or url.username is not None
                or url.path not in ("", "/") or url.query or url.fragment or url.port == 0):
            raise ValueError
    if mobile.get("google_access") and (
            not office.get("google_client_id", "").strip()
            or not office.get("google_client_secret", "").strip() or office.get("google_hosted_domain")):
        raise ValueError
except ValueError:
    raise SystemExit("Invalid Core desktop defaults. Check the phone settings in docs/releases.md.")
PY
fi
