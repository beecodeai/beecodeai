#!/usr/bin/env bash
# Pure bash json_get: no external commands, no command substitution, no subshells.
# API: json_get '<json>' '<path>'
#   0 -> JSON_VALUE / JSON_TYPE set; 1 -> JSON_ERROR / JSON_OFFSET set
# Reads bytes with read -n1 into an indexable array, then parses with O(1) indexing.
# Bash 3.2 compatible: indexed arrays only, no declare -A / mapfile / nameref.

# shellcheck disable=SC2034  # JSON_VALUE/JSON_TYPE/JSON_ERROR/JSON_OFFSET are the public result of json_get
JSON_VALUE=""
JSON_TYPE=""
JSON_ERROR=""
JSON_OFFSET=0

_json_s=""
_json_len=0
_json_i=0
_json_depth=0
_json_max_depth=512
_json_target=""
_json_found=0
_json_path=""
_json_str=""
_json_num=""
_json_utf8_out=""
_json_escaped_key=""
_json_chars=()
_json_slice_out=""

# 只设置错误；返回 0，由调用方显式 return 1（避免 set -e 在函数内部提前退出）。
_json_fail() {
    unset JSON_VALUE JSON_TYPE
    # shellcheck disable=SC2034  # json_get 的公开结果变量；调用方通过它们读取错误信息与偏移
    JSON_ERROR="offset ${_json_i}: ${1}"
    # shellcheck disable=SC2034  # 同上
    JSON_OFFSET=${_json_i}
    return 0
}

_json_skip_ws() {
    local c
    while (( _json_i < _json_len )); do
        c=${_json_chars[_json_i]}
        case ${c} in
            " "|$'\t'|$'\n'|$'\r') _json_i=$(( _json_i + 1 )) ;;
            *) break ;;
        esac
    done
}

_json_is_digit() {
    case ${1} in
        0|1|2|3|4|5|6|7|8|9) return 0 ;;
        *) return 1 ;;
    esac
}

_json_is_hex() {
    case ${1} in
        0|1|2|3|4|5|6|7|8|9|a|b|c|d|e|f|A|B|C|D|E|F) return 0 ;;
        *) return 1 ;;
    esac
}

_json_is_control() {
    if [[ ${1} != [[:cntrl:]] ]]; then
        return 1
    fi
    local code=0
    printf -v code '%d' "'${1}" 2>/dev/null || code=0
    if (( code == 127 )); then
        return 1
    fi
    return 0
}

_json_slice() {
    local start=${1}
    local len=${2}
    local i=0
    local out=""
    while (( i < len )); do
        out+=${_json_chars[start+i]}
        i=$(( i + 1 ))
    done
    _json_slice_out=${out}
}

_json_load_chars() {
    _json_chars=()
    local n=${#_json_s}
    local i=0
    local ch=""
    while (( i < n )); do
        if IFS= read -r -n1 ch; then
            if [[ -z ${ch} ]]; then
                ch=$'\n'
            fi
            _json_chars[i]=${ch}
            i=$(( i + 1 ))
        else
            _json_i=${i}
            _json_fail "unexpected end of input"
            return 1
        fi
    done <<< "${_json_s}"
    return 0
}

_json_check_pointer() {
    local p=${1}
    local n=${#1}
    local i=0
    local c
    if [[ -z ${p} ]]; then
        return 0
    fi
    if [[ ${p:0:1} != "/" ]]; then
        _json_fail "path must be empty or start with /"
        return 1
    fi
    while (( i < n )); do
        c=${p:i:1}
        if [[ ${c} == "~" ]]; then
            i=$(( i + 1 ))
            if (( i >= n )); then
                _json_fail "invalid ~ escape in path"
                return 1
            fi
            c=${p:i:1}
            if [[ ${c} != "0" && ${c} != "1" ]]; then
                _json_fail "invalid ~ escape in path"
                return 1
            fi
        fi
        i=$(( i + 1 ))
    done
    return 0
}

_json_set_scalar() {
    if [[ ${_json_path} == "${_json_target}" ]]; then
        JSON_TYPE=${1}
        JSON_VALUE=${2}
        _json_found=1
    fi
}

_json_capture_container() {
    local path=${1}
    local start=${2}
    local type=${3}
    if [[ ${path} == "${_json_target}" ]]; then
        JSON_TYPE=${type}
        _json_slice "$start" "$(( _json_i - start ))"
        JSON_VALUE=${_json_slice_out}
        _json_found=1
    fi
}

_json_escape_key() {
    local k=${1}
    k=${k//\~/\~0}
    k=${k//\//\~1}
    _json_escaped_key=${k}
}

_json_literal() {
    local word=${1}
    local len=${2}
    local type=${3}
    if (( _json_i + len > _json_len )); then
        _json_fail "invalid literal"
        return 1
    fi
    _json_slice "${_json_i}" "${len}"
    if [[ ${_json_slice_out} != "${word}" ]]; then
        _json_fail "invalid literal"
        return 1
    fi
    _json_i=$(( _json_i + len ))
    _json_set_scalar "${type}" "${word}"
    return 0
}

_json_utf8() {
    local cp=${1}
    local esc=""
    if (( cp < 0x80 )); then
        printf -v esc '\\x%02x' "${cp}"
    elif (( cp < 0x800 )); then
        printf -v esc '\\x%02x\\x%02x' "$(( (cp >> 6) | 0xC0 ))" "$(( (cp & 0x3F) | 0x80 ))"
    elif (( cp < 0x10000 )); then
        printf -v esc '\\x%02x\\x%02x\\x%02x' "$(( (cp >> 12) | 0xE0 ))" "$(( ((cp >> 6) & 0x3F) | 0x80 ))" "$(( (cp & 0x3F) | 0x80 ))"
    else
        printf -v esc '\\x%02x\\x%02x\\x%02x\\x%02x' "$(( (cp >> 18) | 0xF0 ))" "$(( ((cp >> 12) & 0x3F) | 0x80 ))" "$(( ((cp >> 6) & 0x3F) | 0x80 ))" "$(( (cp & 0x3F) | 0x80 ))"
    fi
    printf -v _json_utf8_out '%b' "${esc}"
}

_json_parse_u() {
    local hex=""
    local hex_i=0
    local cp=0
    local lo=0
    if (( _json_i + 4 > _json_len )); then
        _json_fail "invalid \\u escape"
        return 1
    fi
    _json_slice "${_json_i}" 4
    hex=${_json_slice_out}
    hex_i=0
    while (( hex_i < 4 )); do
        _json_is_hex "${hex:hex_i:1}" || { _json_fail "invalid \\u escape"; return 1; }
        hex_i=$(( hex_i + 1 ))
    done
    cp=$(( 16#${hex} ))
    _json_i=$(( _json_i + 4 ))
    if (( cp >= 0xD800 && cp <= 0xDBFF )); then
        if (( _json_i + 6 > _json_len )); then
            _json_fail "lone high surrogate"
            return 1
        fi
        _json_slice "${_json_i}" 2
        if [[ ${_json_slice_out} != "\\u" ]]; then
            _json_fail "lone high surrogate"
            return 1
        fi
        _json_slice "$(( _json_i + 2 ))" 4
        hex=${_json_slice_out}
        hex_i=0
        while (( hex_i < 4 )); do
            _json_is_hex "${hex:hex_i:1}" || { _json_fail "invalid low surrogate"; return 1; }
            hex_i=$(( hex_i + 1 ))
        done
        lo=$(( 16#${hex} ))
        if (( lo < 0xDC00 || lo > 0xDFFF )); then
            _json_fail "invalid low surrogate"
            return 1
        fi
        cp=$(( 0x10000 + (cp - 0xD800) * 0x400 + (lo - 0xDC00) ))
        _json_i=$(( _json_i + 6 ))
    elif (( cp >= 0xDC00 && cp <= 0xDFFF )); then
        _json_fail "lone low surrogate"
        return 1
    fi
    if (( cp == 0 )); then
        _json_str+='\u0000'
        return 0
    fi
    _json_utf8 "${cp}"
    _json_str+=${_json_utf8_out}
    return 0
}

_json_parse_string() {
    local c=""
    local e=""
    _json_str=""
    _json_i=$(( _json_i + 1 ))
    while (( _json_i < _json_len )); do
        c=${_json_chars[_json_i]}
        if [[ ${c} == '"' ]]; then
            _json_i=$(( _json_i + 1 ))
            return 0
        fi
        if [[ ${c} == "\\" ]]; then
            _json_i=$(( _json_i + 1 ))
            if (( _json_i >= _json_len )); then
                _json_fail "unterminated escape"
                return 1
            fi
            e=${_json_chars[_json_i]}
            _json_i=$(( _json_i + 1 ))
            case ${e} in
                '"') _json_str+='"' ;;
                "\\") _json_str+="\\" ;;
                '/') _json_str+='/' ;;
                b) _json_str+=$'\b' ;;
                f) _json_str+=$'\f' ;;
                n) _json_str+=$'\n' ;;
                r) _json_str+=$'\r' ;;
                t) _json_str+=$'\t' ;;
                u) _json_parse_u || return 1 ;;
                *) _json_fail "invalid escape"; return 1 ;;
            esac
        else
            if _json_is_control "${c}"; then
                _json_fail "control character in string"
                return 1
            fi
            _json_str+=${c}
            _json_i=$(( _json_i + 1 ))
        fi
    done
    _json_fail "unterminated string"
    return 1
}

_json_parse_number() {
    local start=${_json_i}
    local c=""
    local d=0
    local e=0
    if [[ ${_json_chars[_json_i]} == "-" ]]; then
        _json_i=$(( _json_i + 1 ))
    fi
    if (( _json_i >= _json_len )); then
        _json_fail "invalid number"
        return 1
    fi
    c=${_json_chars[_json_i]}
    if [[ ${c} == "0" ]]; then
        _json_i=$(( _json_i + 1 ))
    elif _json_is_digit "${c}"; then
        while (( _json_i < _json_len )); do
            c=${_json_chars[_json_i]}
            _json_is_digit "${c}" || break
            _json_i=$(( _json_i + 1 ))
        done
    else
        _json_fail "invalid number"
        return 1
    fi
    if (( _json_i < _json_len )); then
        if [[ ${_json_chars[_json_i]} == "." ]]; then
            _json_i=$(( _json_i + 1 ))
            d=${_json_i}
            while (( _json_i < _json_len )); do
                c=${_json_chars[_json_i]}
                _json_is_digit "${c}" || break
                _json_i=$(( _json_i + 1 ))
            done
            if (( _json_i == d )); then
                _json_fail "invalid number"
                return 1
            fi
        fi
    fi
    if (( _json_i < _json_len )); then
        c=${_json_chars[_json_i]}
        if [[ ${c} == "e" || ${c} == "E" ]]; then
            _json_i=$(( _json_i + 1 ))
            if (( _json_i < _json_len )); then
                c=${_json_chars[_json_i]}
                if [[ ${c} == "+" || ${c} == "-" ]]; then
                    _json_i=$(( _json_i + 1 ))
                fi
            fi
            e=${_json_i}
            while (( _json_i < _json_len )); do
                c=${_json_chars[_json_i]}
                _json_is_digit "${c}" || break
                _json_i=$(( _json_i + 1 ))
            done
            if (( _json_i == e )); then
                _json_fail "invalid number"
                return 1
            fi
        fi
    fi
    _json_slice "$start" "$(( _json_i - start ))"
    _json_num=${_json_slice_out}
    return 0
}

_json_parse_value() {
    local c=""
    _json_skip_ws
    if (( _json_i >= _json_len )); then
        _json_fail "unexpected end of input"
        return 1
    fi
    c=${_json_chars[_json_i]}
    case ${c} in
        "{") _json_parse_object ;;
        "[") _json_parse_array ;;
        '"') _json_parse_string || return 1
             _json_set_scalar "string" "${_json_str}" ;;
        t) _json_literal true 4 boolean ;;
        f) _json_literal false 5 boolean ;;
        n) _json_literal null 4 null ;;
        -|0|1|2|3|4|5|6|7|8|9) _json_parse_number || return 1
                 _json_set_scalar "number" "${_json_num}" ;;
        *) _json_fail "unexpected character"
           return 1 ;;
    esac
}

_json_parse_object() {
    local start=${_json_i}
    local self=${_json_path}
    local key=""
    local child=""
    local escaped=""
    local dup=0
    local seen_i=0
    local -a seen_keys=()
    _json_depth=$(( _json_depth + 1 ))
    if (( _json_depth > _json_max_depth )); then
        _json_fail "nesting too deep"
        return 1
    fi
    _json_i=$(( _json_i + 1 ))
    _json_skip_ws
    if (( _json_i < _json_len )) && [[ ${_json_chars[_json_i]} == "}" ]]; then
        _json_i=$(( _json_i + 1 ))
        _json_capture_container "${self}" "${start}" "object"
        _json_depth=$(( _json_depth - 1 ))
        return 0
    fi
    while :; do
        _json_skip_ws
        if (( _json_i >= _json_len )) || [[ ${_json_chars[_json_i]} != '"' ]]; then
            _json_fail "object key must be a string"
            return 1
        fi
        _json_parse_string || return 1
        key=${_json_str}
        _json_skip_ws
        if (( _json_i >= _json_len )) || [[ ${_json_chars[_json_i]} != ":" ]]; then
            _json_fail "expected ':'"
            return 1
        fi
        _json_i=$(( _json_i + 1 ))
        _json_escape_key "${key}"
        escaped=${_json_escaped_key}
        child="${self}/${escaped}"
        dup=0
        seen_i=0
        while (( seen_i < ${#seen_keys[@]} )); do
            if [[ ${seen_keys[seen_i]} == "${key}" ]]; then
                dup=1
                break
            fi
            seen_i=$(( seen_i + 1 ))
        done
        if (( dup == 1 )); then
            if [[ ${_json_target} == "${child}" || ${_json_target} == "${child}/"* ]]; then
                _json_found=0
                JSON_VALUE=""
                JSON_TYPE=""
            fi
        else
            seen_keys+=("${key}")
        fi
        _json_path=${child}
        _json_parse_value || return 1
        _json_path=${self}
        _json_skip_ws
        if (( _json_i >= _json_len )); then
            _json_fail "unterminated object"
            return 1
        fi
        case ${_json_chars[_json_i]} in
            ",") _json_i=$(( _json_i + 1 )) ;;
            "}") _json_i=$(( _json_i + 1 )); break ;;
            *) _json_fail "expected ',' or '}'"; return 1 ;;
        esac
    done
    _json_capture_container "${self}" "${start}" "object"
    _json_depth=$(( _json_depth - 1 ))
    return 0
}

_json_parse_array() {
    local start=${_json_i}
    local self=${_json_path}
    local idx=0
    _json_depth=$(( _json_depth + 1 ))
    if (( _json_depth > _json_max_depth )); then
        _json_fail "nesting too deep"
        return 1
    fi
    _json_i=$(( _json_i + 1 ))
    _json_skip_ws
    if (( _json_i < _json_len )) && [[ ${_json_chars[_json_i]} == "]" ]]; then
        _json_i=$(( _json_i + 1 ))
        _json_capture_container "${self}" "${start}" "array"
        _json_depth=$(( _json_depth - 1 ))
        return 0
    fi
    while :; do
        _json_path="${self}/${idx}"
        _json_parse_value || return 1
        _json_path=${self}
        idx=$(( idx + 1 ))
        _json_skip_ws
        if (( _json_i >= _json_len )); then
            _json_fail "unterminated array"
            return 1
        fi
        case ${_json_chars[_json_i]} in
            ",") _json_i=$(( _json_i + 1 )) ;;
            "]") _json_i=$(( _json_i + 1 )); break ;;
            *) _json_fail "expected ',' or ']'"; return 1 ;;
        esac
    done
    _json_capture_container "${self}" "${start}" "array"
    _json_depth=$(( _json_depth - 1 ))
    return 0
}

_json_normalize_path() {
    local p=${1}
    local out=""
    local i=0
    local n=${#1}
    local c=""
    local key=""
    local start=0
    local j=0
    if [[ -z ${p} || ${p:0:1} == "/" ]]; then
        _json_normalized=${p}
        return 0
    fi
    if [[ ${p} == "." ]]; then
        _json_normalized=""
        return 0
    fi
    while (( i < n )); do
        c=${p:i:1}
        case ${c} in
            ".")
                i=$(( i + 1 ))
                start=${i}
                while (( i < n )); do
                    c=${p:i:1}
                    if [[ ${c} == "." || ${c} == "[" ]]; then
                        break
                    fi
                    i=$(( i + 1 ))
                done
                key=${p:start:i-start}
                if [[ -z ${key} ]]; then
                    _json_fail "empty key in path"
                    return 1
                fi
                _json_escape_key "${key}"
                out+="/${_json_escaped_key}"
                ;;
            "[")
                i=$(( i + 1 ))
                start=${i}
                while (( i < n )); do
                    c=${p:i:1}
                    if [[ ${c} == "]" ]]; then
                        break
                    fi
                    i=$(( i + 1 ))
                done
                if (( i >= n )); then
                    _json_fail "unterminated index in path"
                    return 1
                fi
                key=${p:start:i-start}
                if [[ -z ${key} ]]; then
                    _json_fail "empty index in path"
                    return 1
                fi
                j=0
                while (( j < ${#key} )); do
                    if ! _json_is_digit "${key:j:1}"; then
                        _json_fail "invalid index in path"
                        return 1
                    fi
                    j=$(( j + 1 ))
                done
                out+="/${key}"
                i=$(( i + 1 ))
                ;;
            *)
                _json_fail "invalid path"
                return 1
                ;;
        esac
    done
    _json_normalized=${out}
    return 0
}

json_get() {
    local old_lc_all=${LC_ALL-}
    local had_lc_all=${LC_ALL+x}
    unset JSON_VALUE JSON_TYPE JSON_ERROR JSON_OFFSET
    LC_ALL=C
    _json_s=${1:-}
    _json_i=0
    local rc=0
    _json_load_chars || rc=$?
    if (( rc == 0 )); then
        _json_run "${2:-}" || rc=$?
    fi
    if [[ -n ${had_lc_all} ]]; then
        LC_ALL=${old_lc_all}
    else
        unset LC_ALL
    fi
    return ${rc}
}

_json_run() {
    _json_len=${#_json_chars[@]}
    _json_i=0
    _json_depth=0
    _json_found=0
    _json_path=""
    _json_normalize_path "${1:-}" || return 1
    _json_target=${_json_normalized}
    _json_check_pointer "${_json_target}" || return 1
    _json_parse_value || return 1
    _json_skip_ws
    if (( _json_i != _json_len )); then
        _json_fail "trailing characters"
        return 1
    fi
    if (( _json_found == 0 )); then
        _json_fail "path not found"
        return 1
    fi
    unset JSON_ERROR JSON_OFFSET
    return 0
}