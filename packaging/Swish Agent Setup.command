#!/bin/bash
set -euo pipefail
AGENT="/Library/Application Support/Swish Agent"
exec "$AGENT/node" "$AGENT/setup-agent.js"
