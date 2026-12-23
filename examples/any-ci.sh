# Copy this into your repository. See README.md for the settings.
# Needs Node.js 20 or later, curl and tar. Run it in the checked-out repository.
export EYEON_REPOSITORY="git.example.com/team/app"   # server and path of this repository
export EYEON_SHA="$(git rev-parse HEAD)"
export EYEON_RECORD=false                            # true only on your main branch
E=$(mktemp -d) && curl -fsSL https://github.com/securithm/eyeon-inventory-action/archive/v1.tar.gz | tar -xz -C "$E" --strip-components=1 && node "$E/index.js"
