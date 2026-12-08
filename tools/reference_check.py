#!/usr/bin/env python
"""Эталонные проверки Data Matrix для TypeScript-порта.

Генерирует «золотые» векторы из Python-кодека (tools/dm.py): кодовые слова из
GS1-строки, матрица 36x36 из готового потока (sha1 + число тёмных модулей),
ASCII-арт матрицы.

Запуск:
    python tools/reference_check.py            # печать отчёта
    python tools/reference_check.py --json     # JSON для тестов
"""
import argparse
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import dm  # noqa: E402

# Поток кодовых слов эталона лежит рядом с тестами.
STREAM_PATH = os.path.join(
    HERE, "..", "src", "lib", "__tests__", "fixtures", "restored_stream.bin"
)

CONTENT_GS1 = "(01)04660153658471(21)000006JLIGQDQ(91)EE11(92)DlquiZFgBK2KzY6h27x9DEcd3lWoPra4bvovNY/tfbk="

# AI с фиксированной длиной значения.
FIXED_LEN_AI = {
    "00": 18, "01": 14, "02": 14, "03": 14,
    "11": 6, "12": 6, "13": 6, "15": 6, "16": 6, "17": 6,
    "20": 2, "41": 30,
    "410": 30, "411": 30, "412": 30, "413": 30,
    "414": 30, "415": 30, "416": 30, "417": 30,
    "8018": 18, "8100": 6, "8101": 10, "8102": 2,
}

PAD = 129
FNC1 = 232
CODE_GS = 30
GS = 0x1D


def parse_gs1_elements(text):
    elements = []
    i, n = 0, len(text)
    while i < n:
        if text[i] != "(":
            if text[i].isspace():
                i += 1
                continue
            raise ValueError(f"неожиданный символ {text[i]!r} на позиции {i}")
        j = text.find(")", i)
        if j < 0:
            raise ValueError(f"не закрыта скобка AI на позиции {i}")
        ai = text[i + 1:j]
        k = text.find("(", j)
        value = text[j + 1:k] if k >= 0 else text[j + 1:]
        elements.append((ai, value))
        i = j + 1 + len(value)
    return elements


def gs1_to_bytes(elements, trailing_sep=False):
    out = bytearray()
    last = len(elements) - 1
    for idx, (ai, value) in enumerate(elements):
        out += ai.encode("ascii")
        out += value.encode("ascii")
        variable = ai not in FIXED_LEN_AI
        if variable and (idx < last or trailing_sep):
            out.append(GS)
    return bytes(out)


def encode_ascii(data, fnc1_first=True, fnc1_separators=False):
    cw = []
    if fnc1_first:
        cw.append(FNC1)
    i, n = 0, len(data)
    while i < n:
        b = data[i]
        if b == GS:
            cw.append(FNC1 if fnc1_separators else CODE_GS)
            i += 1
            continue
        if 48 <= b <= 57 and i + 1 < n and 48 <= data[i + 1] <= 57:
            cw.append(130 + (b - 48) * 10 + (data[i + 1] - 48))
            i += 2
            continue
        if b < 128:
            cw.append(b + 1)
            i += 1
            continue
        raise ValueError("байт вне ASCII-диапазона")
    return cw


def matrix_sha1(matrix):
    flat = bytearray()
    for row in matrix:
        flat.extend(1 if v else 0 for v in row)
    return hashlib.sha1(bytes(flat)).hexdigest()


def matrix_art(matrix):
    """ASCII-арт: каждая строка — 2 модуля по вертикали."""
    lines = []
    for r in range(0, len(matrix), 2):
        parts = []
        for c in range(len(matrix[r])):
            v = matrix[r][c]
            if r + 1 < len(matrix):
                v = v or matrix[r + 1][c]
            parts.append("##" if v else "  ")
        lines.append("".join(parts))
    return lines


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    elements = parse_gs1_elements(CONTENT_GS1)
    data = gs1_to_bytes(elements)
    codewords = encode_ascii(data, fnc1_first=True)

    si = dm.by_size(36)
    padded = list(codewords) + [PAD] * (si.data_capacity - len(codewords))

    stream = None
    if os.path.exists(STREAM_PATH):
        stream = list(open(STREAM_PATH, "rb").read())

    matrix_from_stream = None
    if stream is not None:
        matrix_from_stream = dm.build_symbol(list(stream[:si.data_capacity]), si)

    result = {
        "contentGs1": CONTENT_GS1,
        "gs1BytesHex": data.hex(),
        "gs1BytesLen": len(data),
        "codewords": codewords,
        "codewordsLen": len(codewords),
        "paddedLen": len(padded),
        "streamHex": bytes(stream).hex() if stream else None,
        "streamLen": len(stream) if stream else None,
        "prefixMatchesStream": (stream is not None and codewords == list(stream[:len(codewords)])),
        "matrixSha1": matrix_sha1(matrix_from_stream) if matrix_from_stream else None,
        "matrixInk": sum(sum(1 for v in row if v) for row in matrix_from_stream) if matrix_from_stream else None,
        "matrixArt": matrix_art(matrix_from_stream) if matrix_from_stream else None,
    }

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    print("GS1-строка:", CONTENT_GS1)
    print("элементная строка:", data.hex())
    print("  байт:", len(data))
    print("кодовых слов (ASCII-режим):", len(codewords))
    print("  первые 12:", codewords[:12])
    print("поток в файле:", result["streamLen"], "байт")
    print("префикс потока совпадает с кодовыми словами:", result["prefixMatchesStream"])
    if matrix_from_stream:
        print("sha1(матрица 36x36):", result["matrixSha1"])
        print("тёмных модулей:", result["matrixInk"])
        print("ASCII-арт:")
        for line in result["matrixArt"]:
            print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
