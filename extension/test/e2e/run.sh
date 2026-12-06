#!/bin/sh
# Pack the extension as an xpi and run the headless-Firefox E2E test.
# Needs: firefox, a geckodriver binary ($GECKODRIVER, default /tmp/opencode/geckodriver).
set -e
cd "$(dirname "$0")/../.."
XPI="${XPI:-/tmp/opencode/mpr-ext.xpi}"
python3 - "$XPI" <<'EOF'
import os, sys, zipfile
out = sys.argv[1]
zf = zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED)
for root, dirs, files in os.walk("."):
    dirs[:] = [d for d in dirs if d != "test"]
    for f in sorted(files):
        p = os.path.join(root, f)
        zf.write(p, os.path.relpath(p, "."))
zf.close()
print("packed", out)
EOF
XPI="$XPI" GECKODRIVER="${GECKODRIVER:-/tmp/opencode/geckodriver}" node test/e2e/e2e.mjs