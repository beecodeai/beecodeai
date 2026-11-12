#!/usr/bin/env bash
# Tests for json.sh. No command substitution / pipes in the test body.
set -u
HERE=${0%/*}
if [[ $HERE == "$0" ]]; then HERE=.; fi
# shellcheck disable=SC1091
source "$HERE/json.sh"

_fail=0

_ok() {
    local name=$1 json=$2 path=$3 expv=$4 expt=$5
    if ! json_get "$json" "$path"; then
        printf 'FAIL %s: unexpected error: %s\n' "$name" "$JSON_ERROR"
        _fail=1
        return
    fi
    if [[ $JSON_VALUE != "$expv" ]]; then
        printf 'FAIL %s: value <%s> != <%s>\n' "$name" "$JSON_VALUE" "$expv"
        _fail=1
        return
    fi
    if [[ $JSON_TYPE != "$expt" ]]; then
        printf 'FAIL %s: type <%s> != <%s>\n' "$name" "$JSON_TYPE" "$expt"
        _fail=1
        return
    fi
    printf 'ok   %s\n' "$name"
}

_err() {
    local name=$1 json=$2 path=$3
    if json_get "$json" "$path"; then
        printf 'FAIL %s: expected error, got value <%s> type <%s>\n' "$name" "$JSON_VALUE" "$JSON_TYPE"
        _fail=1
        return
    fi
    if [[ -z $JSON_ERROR ]]; then
        printf 'FAIL %s: error message empty\n' "$name"
        _fail=1
        return
    fi
    printf 'ok   %s (%s)\n' "$name" "$JSON_ERROR"
}

_ok "number" '{"a":1}' '/a' '1' number
_ok "single-digit" '{"a":9}' '/a' '9' number
_ok "zero" '{"a":0}' '/a' '0' number
_ok "negative-exp" '{"a":-1.5e+2}' '/a' '-1.5e+2' number
_ok "string" '{"a":"x"}' '/a' 'x' string
_ok "true" '{"a":true}' '/a' 'true' boolean
_ok "false" '{"a":false}' '/a' 'false' boolean
_ok "null" '{"a":null}' '/a' 'null' null
_ok "root-scalar" '42' '' '42' number
_ok "root-object" '{"a":1}' '' '{"a":1}' object
_ok "nested" '{"a":{"b":[1,2,{"c":"d"}]}}' '/a/b/2/c' 'd' string
_ok "array-index" '{"a":[10,20]}' '/a/1' '20' number
_ok "jq-root" '{"a":1}' '.' '{"a":1}' object
_ok "jq-key" '{"a":1}' '.a' '1' number
_ok "jq-nested" '{"a":{"b":[1,{"c":2}]}}' '.a.b[1].c' '2' number
_ok "jq-array-root" '[10,20]' '[1]' '20' number
_ok "pointer-slash" '{"a/b":1,"c~d":2}' '/a~1b' '1' number
_ok "pointer-tilde" '{"a/b":1,"c~d":2}' '/c~0d' '2' number
_ok "empty-key" '{"":7}' '/' '7' number
_ok "empty-object" '{"a":{}}' '/a' '{}' object
_ok "empty-array" '{"a":[]}' '/a' '[]' array
_ok "whitespace" ' { "a" : [ 1 , 2 ] } ' '/a/1' '2' number
_ok "duplicate-last" '{"a":1,"a":2}' '/a' '2' number
_ok "big-number" '{"a":12345678901234567890}' '/a' '12345678901234567890' number
_ok "escapes" '{"s":"a\nb\t\"c\\d\/e"}' '/s' $'a\nb\t"c\\d/e' string
_ok "unicode-cjk" '{"s":"\u4e2d\u6587"}' '/s' '中文' string
_ok "unicode-latin" '{"s":"caf\u00e9"}' '/s' 'café' string
_ok "unicode-emoji" '{"s":"\uD83D\uDE00"}' '/s' '😀' string

_err "empty-input" '' ''
_err "spaces-only" '   ' ''
_err "open-object" '{' ''
_err "missing-value" '{"a":}' '/a'
_err "missing-colon" '{"a" 1}' '/a'
_err "trailing-comma-object" '{"a":1,}' '/a'
_err "trailing-comma-array" '[1,]' '/0'
_err "missing-comma" '[1 2]' '/0'
_err "unterminated-string" '{"a":"x}' '/a'
_err "raw-control" $'{"a":"x\ty"}' '/a'
_err "raw-newline" $'{"a":"x\ny"}' '/a'
_ok "token-newlines" $'{\n"a" :\n 1\n}' '/a' '1' number
_err "bad-escape" '{"a":"\x"}' '/a'
_err "bad-unicode" '{"a":"\u12G4"}' '/a'
_err "lone-high" '{"a":"\uD800"}' '/a'
_err "lone-low" '{"a":"\uDC00"}' '/a'
_err "leading-zero" '01' ''
_err "fullwidth-digit" '[１]' ''
_err "plus-number" '+1' ''
_err "dot-five" '.5' ''
_err "one-dot" '1.' ''
_err "exp-no-digits" '1e' ''
_err "exp-sign-no-digits" '1e+' ''
_err "truex" 'truex' ''
_err "trailing-garbage" '{"a":1}x' '/a'
_err "invalid-pointer" '{"a":1}' 'a'
_err "jq-empty-key" '{"a":1}' '.a..b'
_err "jq-unterminated-index" '[1]' '[0'
_err "jq-empty-index" '[1]' '[]'
_err "jq-non-digit-index" '[1]' '[x]'
_err "invalid-pointer-escape" '{"a":1}' '/a~2'
_err "missing-path" '{"a":1}' '/b'
_err "array-range" '[1]' '/1'
_ok "nul-replaced" '{"a":"\u0000"}' '/a' '\u0000' string
_err "duplicate-subtree" '{"a":{"x":1},"a":{}}' '/a/x'

deep=""
i=0
while (( i < 600 )); do
    deep+="["
    i=$(( i + 1 ))
done
deep+="1"
i=0
while (( i < 600 )); do
    deep+="]"
    i=$(( i + 1 ))
done
_err "too-deep" "$deep" ''

json_get '{"a":1}' '.a' || true
if [[ -n ${JSON_ERROR+x} ]]; then
    printf 'FAIL success left JSON_ERROR set\n'
    _fail=1
fi
json_get '{"a":}' '.a' || true
if [[ -n ${JSON_VALUE+x} ]]; then
    printf 'FAIL failure left JSON_VALUE set\n'
    _fail=1
fi

if (( _fail == 0 )); then
    printf 'ALL TESTS PASSED\n'
    exit 0
fi
printf 'SOME TESTS FAILED\n'
exit 1