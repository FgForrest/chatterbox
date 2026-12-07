#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 || ! ${1:-} =~ ^[0-9]+$ || -z ${2:-} ]]; then
    echo "Usage: reply-to-review-comment <comment-id> <body>" >&2
    exit 2
fi

jq -e --arg id "$1" '
    any(.inline_comments[]; (.id | tostring) == $id and .in_reply_to_id == null)
' "$RUNNER_TEMP/pr-review-history.json" > /dev/null

gh api --method POST \
    "repos/${GITHUB_REPOSITORY}/pulls/${REVIEW_PR_NUMBER}/comments/$1/replies" \
    --raw-field "body=$2" --jq .html_url
