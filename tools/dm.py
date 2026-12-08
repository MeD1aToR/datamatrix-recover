"""Data Matrix ECC200 encoder/decoder — port of zxing-cpp (DMBitLayout, DMECEncoder, DMWriter).
Verified by round-trip decode with zxing-cpp itself.
"""
from dataclasses import dataclass

# ------------------------------------------------------------------ symbol table
@dataclass
class SymbolInfo:
    rectangular: bool
    data_capacity: int
    error_codewords: int
    block_w: int
    block_h: int
    regions: int
    rs_block_data: int = -1
    rs_block_error: int = -1

    def __post_init__(self):
        if self.rs_block_data < 0:
            self.rs_block_data = self.data_capacity
        if self.rs_block_error < 0:
            self.rs_block_error = self.error_codewords

    @property
    def h_regions(self):
        return {1: 1, 2: 2, 4: 2, 16: 4, 36: 6}[self.regions]

    @property
    def v_regions(self):
        return {1: 1, 2: 2, 4: 2, 16: 4, 36: 6}[self.regions]

    @property
    def data_w(self):
        return self.h_regions * self.block_w

    @property
    def data_h(self):
        return self.v_regions * self.block_h

    @property
    def width(self):
        return self.data_w + self.h_regions * 2

    @property
    def height(self):
        return self.data_h + self.v_regions * 2

    @property
    def codeword_count(self):
        return self.data_capacity + self.error_codewords


SYMBOLS = [
    SymbolInfo(False, 3, 5, 8, 8, 1), SymbolInfo(False, 5, 7, 10, 10, 1),
    SymbolInfo(True, 5, 7, 16, 6, 1), SymbolInfo(False, 8, 10, 12, 12, 1),
    SymbolInfo(True, 10, 11, 14, 6, 2), SymbolInfo(False, 12, 12, 14, 14, 1),
    SymbolInfo(True, 16, 14, 24, 10, 1),
    SymbolInfo(False, 18, 14, 16, 16, 1), SymbolInfo(False, 22, 18, 18, 18, 1),
    SymbolInfo(True, 22, 18, 16, 10, 2), SymbolInfo(False, 30, 20, 20, 20, 1),
    SymbolInfo(True, 32, 24, 16, 14, 2), SymbolInfo(False, 36, 24, 22, 22, 1),
    SymbolInfo(False, 44, 28, 24, 24, 1), SymbolInfo(True, 49, 28, 22, 14, 2),
    SymbolInfo(False, 62, 36, 14, 14, 4), SymbolInfo(False, 86, 42, 16, 16, 4),
    SymbolInfo(False, 114, 48, 18, 18, 4), SymbolInfo(False, 144, 56, 20, 20, 4),
    SymbolInfo(False, 174, 68, 22, 22, 4),
    SymbolInfo(False, 204, 84, 24, 24, 4, 102, 42),
    SymbolInfo(False, 280, 112, 14, 14, 16, 140, 56),
    SymbolInfo(False, 368, 144, 16, 16, 16, 92, 36),
    SymbolInfo(False, 456, 192, 18, 18, 16, 114, 48),
    SymbolInfo(False, 576, 224, 20, 20, 16, 144, 56),
    SymbolInfo(False, 696, 272, 22, 22, 16, 174, 68),
    SymbolInfo(False, 816, 336, 24, 24, 16, 136, 56),
    SymbolInfo(False, 1050, 408, 18, 18, 36, 175, 68),
    SymbolInfo(False, 1304, 496, 20, 20, 36, 163, 62),
    SymbolInfo(False, 1558, 620, 22, 22, 36, -1, 62),
]


def by_size(n):
    for si in SYMBOLS:
        if not si.rectangular and si.width == n and si.height == n:
            return si
    raise KeyError(n)


# ---------------------------------------------------------------------- GF(256)
LOG = [
    0, 255, 1, 240, 2, 225, 241, 53, 3, 38, 226, 133, 242, 43, 54, 210,
    4, 195, 39, 114, 227, 106, 134, 28, 243, 140, 44, 23, 55, 118, 211, 234,
    5, 219, 196, 96, 40, 222, 115, 103, 228, 78, 107, 125, 135, 8, 29, 162,
    244, 186, 141, 180, 45, 99, 24, 49, 56, 13, 119, 153, 212, 199, 235, 91,
    6, 76, 220, 217, 197, 11, 97, 184, 41, 36, 223, 253, 116, 138, 104, 193,
    229, 86, 79, 171, 108, 165, 126, 145, 136, 34, 9, 74, 30, 32, 163, 84,
    245, 173, 187, 204, 142, 81, 181, 190, 46, 88, 100, 159, 25, 231, 50, 207,
    57, 147, 14, 67, 120, 128, 154, 248, 213, 167, 200, 63, 236, 110, 92, 176,
    7, 161, 77, 124, 221, 102, 218, 95, 198, 90, 12, 152, 98, 48, 185, 179,
    42, 209, 37, 132, 224, 52, 254, 239, 117, 233, 139, 22, 105, 27, 194, 113,
    230, 206, 87, 158, 80, 189, 172, 203, 109, 175, 166, 62, 127, 247, 146, 66,
    137, 192, 35, 252, 10, 183, 75, 216, 31, 83, 33, 73, 164, 144, 85, 170,
    246, 65, 174, 61, 188, 202, 205, 157, 143, 169, 82, 72, 182, 215, 191, 251,
    47, 178, 89, 151, 101, 94, 160, 123, 26, 112, 232, 21, 51, 238, 208, 131,
    58, 69, 148, 18, 15, 16, 68, 17, 121, 149, 129, 19, 155, 59, 249, 70,
    214, 250, 168, 71, 201, 156, 64, 60, 237, 130, 111, 20, 93, 122, 177, 150,
]
ALOG = [
    1, 2, 4, 8, 16, 32, 64, 128, 45, 90, 180, 69, 138, 57, 114, 228,
    229, 231, 227, 235, 251, 219, 155, 27, 54, 108, 216, 157, 23, 46, 92, 184,
    93, 186, 89, 178, 73, 146, 9, 18, 36, 72, 144, 13, 26, 52, 104, 208,
    141, 55, 110, 220, 149, 7, 14, 28, 56, 112, 224, 237, 247, 195, 171, 123,
    246, 193, 175, 115, 230, 225, 239, 243, 203, 187, 91, 182, 65, 130, 41, 82,
    164, 101, 202, 185, 95, 190, 81, 162, 105, 210, 137, 63, 126, 252, 213, 135,
    35, 70, 140, 53, 106, 212, 133, 39, 78, 156, 21, 42, 84, 168, 125, 250,
    217, 159, 19, 38, 76, 152, 29, 58, 116, 232, 253, 215, 131, 43, 86, 172,
    117, 234, 249, 223, 147, 11, 22, 44, 88, 176, 77, 154, 25, 50, 100, 200,
    189, 87, 174, 113, 226, 233, 255, 211, 139, 59, 118, 236, 245, 199, 163, 107,
    214, 129, 47, 94, 188, 85, 170, 121, 242, 201, 191, 83, 166, 97, 194, 169,
    127, 254, 209, 143, 51, 102, 204, 181, 71, 142, 49, 98, 196, 165, 103, 206,
    177, 79, 158, 17, 34, 68, 136, 61, 122, 244, 197, 167, 99, 198, 161, 111,
    222, 145, 15, 30, 60, 120, 240, 205, 183, 67, 134, 33, 66, 132, 37, 74,
    148, 5, 10, 20, 40, 80, 160, 109, 218, 153, 31, 62, 124, 248, 221, 151,
    3, 6, 12, 24, 48, 96, 192, 173, 119, 238, 241, 207, 179, 75, 150, 1,
]

FACTORS = [
    [228, 48, 15, 111, 62],
    [23, 68, 144, 134, 240, 92, 254],
    [28, 24, 185, 166, 223, 248, 116, 255, 110, 61],
    [175, 138, 205, 12, 194, 168, 39, 245, 60, 97, 120],
    [41, 153, 158, 91, 61, 42, 142, 213, 97, 178, 100, 242],
    [156, 97, 192, 252, 95, 9, 157, 119, 138, 45, 18, 186, 83, 185],
    [83, 195, 100, 39, 188, 75, 66, 61, 241, 213, 109, 129, 94, 254, 225, 48, 90, 188],
    [15, 195, 244, 9, 233, 71, 168, 2, 188, 160, 153, 145, 253, 79, 108, 82, 27, 174, 186, 172],
    [52, 190, 88, 205, 109, 39, 176, 21, 155, 197, 251, 223, 155, 21, 5, 172, 254, 124, 12, 181,
     184, 96, 50, 193],
    [211, 231, 43, 97, 71, 96, 103, 174, 37, 151, 170, 53, 75, 34, 249, 121, 17, 138, 110, 213,
     141, 136, 120, 151, 233, 168, 93, 255],
    [245, 127, 242, 218, 130, 250, 162, 181, 102, 120, 84, 179, 220, 251, 80, 182, 229, 18, 2, 4,
     68, 33, 101, 137, 95, 119, 115, 44, 175, 184, 59, 25, 225, 98, 81, 112],
    [77, 193, 137, 31, 19, 38, 22, 153, 247, 105, 122, 2, 245, 133, 242, 8, 175, 95, 100, 9, 167,
     105, 214, 111, 57, 121, 21, 1, 253, 57, 54, 101, 248, 202, 69, 50, 150, 177, 226, 5, 9, 5],
    [245, 132, 172, 223, 96, 32, 117, 22, 238, 133, 238, 231, 205, 188, 237, 87, 191, 106, 16, 147,
     118, 23, 37, 90, 170, 205, 131, 88, 120, 100, 66, 138, 186, 240, 82, 44, 176, 87, 187, 147,
     160, 175, 69, 213, 92, 253, 225, 19],
    [175, 9, 223, 238, 12, 17, 220, 208, 100, 29, 175, 170, 230, 192, 215, 235, 150, 159, 36, 223,
     38, 200, 132, 54, 228, 146, 218, 234, 117, 203, 29, 232, 144, 238, 22, 150, 201, 117, 62, 207,
     164, 13, 137, 245, 127, 67, 247, 28, 155, 43, 203, 107, 233, 53, 143, 46],
    [242, 93, 169, 50, 144, 210, 39, 118, 202, 188, 201, 189, 143, 108, 196, 37, 185, 112, 134, 230,
     245, 63, 197, 190, 250, 106, 185, 221, 175, 64, 114, 71, 161, 44, 147, 6, 27, 218, 51, 63, 87,
     10, 40, 130, 188, 17, 163, 31, 176, 170, 4, 107, 232, 7, 94, 166, 224, 124, 86, 47, 11, 204],
    [220, 228, 173, 89, 251, 149, 159, 56, 89, 33, 147, 244, 154, 36, 73, 127, 213, 136, 248, 180,
     234, 197, 158, 177, 68, 122, 93, 213, 15, 160, 227, 236, 66, 139, 153, 185, 202, 167, 179, 25,
     220, 232, 96, 210, 231, 136, 223, 239, 181, 241, 59, 52, 172, 25, 49, 232, 211, 189, 64, 54,
     108, 153, 132, 63, 96, 103, 82, 186],
]


def gmul(a, b):
    if a == 0 or b == 0:
        return 0
    return ALOG[(LOG[a] + LOG[b]) % 255]


def create_ecc_block(data, code_offset, code_length, ecc_offset, ecc_length, stride):
    poly = next(p for p in FACTORS if len(p) == ecc_length)
    ecc = [0] * ecc_length
    for i in range(code_length):
        m = ecc[-1] ^ data[code_offset + i * stride]
        for k in range(len(ecc) - 1, 0, -1):
            ecc[k] = ecc[k - 1] ^ gmul(m, poly[k])
        ecc[0] = gmul(m, poly[0])
    for i in range(ecc_length):
        data[ecc_offset + i * stride] = ecc[ecc_length - 1 - i]
    return data


def encode_ecc200(codewords, si):
    data = list(codewords)
    assert len(data) == si.data_capacity
    data += [0] * si.error_codewords
    blocks = si.data_capacity // si.rs_block_data
    if blocks == 1:
        create_ecc_block(data, 0, si.data_capacity, si.data_capacity, si.error_codewords, 1)
    else:
        for b in range(blocks):
            create_ecc_block(data, b, si.data_capacity // blocks,
                             si.data_capacity + b, si.rs_block_error, blocks)
    return data


# ------------------------------------------------------------------- placement
CORNER1 = [(-1, 0), (-1, 1), (-1, 2), (0, -2), (0, -1), (1, -1), (2, -1), (3, -1)]
CORNER2 = [(-3, 0), (-2, 0), (-1, 0), (0, -4), (0, -3), (0, -2), (0, -1), (1, -1)]
CORNER3 = [(-1, 0), (-1, -1), (0, -3), (0, -2), (0, -1), (1, -3), (1, -2), (1, -1)]
CORNER4 = [(-3, 0), (-2, 0), (-1, 0), (0, -2), (0, -1), (1, -1), (2, -1), (3, -1)]
UTAH_DELTA = [(-2, -2), (-2, -1), (-1, -2), (-1, -1), (-1, 0), (0, -2), (0, -1), (0, 0)]


def visit_matrix(num_rows, num_cols):
    """Yields groups of 8 (row, col) positions in placement order."""
    visited = set()

    def clamp(i, mx):
        return i + mx if i < 0 else i

    def corner(arr):
        res = [(clamp(r, num_rows), clamp(c, num_cols)) for r, c in arr]
        for p in res:
            visited.add((p[1], p[0]))
        return res

    def utah(row, col):
        res = []
        for dr, dc in UTAH_DELTA:
            r, c = row + dr, col + dc
            if r < 0:
                r += num_rows
                c += 4 - ((num_rows + 4) % 8)
            if c < 0:
                c += num_cols
                r += 4 - ((num_cols + 4) % 8)
            if r >= num_rows:
                r -= num_rows
            res.append((r, c))
        for p in res:
            visited.add((p[1], p[0]))
        return res

    row, col = 4, 0
    while True:
        if row == num_rows and col == 0:
            yield corner(CORNER1)
        elif row == num_rows - 2 and col == 0 and num_cols % 4 != 0:
            yield corner(CORNER2)
        elif row == num_rows + 4 and col == 2 and num_cols % 8 == 0:
            yield corner(CORNER3)
        elif row == num_rows - 2 and col == 0 and num_cols % 8 == 4:
            yield corner(CORNER4)

        while True:
            if row < num_rows and col >= 0 and (col, row) not in visited:
                yield utah(row, col)
            row -= 2
            col += 2
            if not (row >= 0 and col < num_cols):
                break
        row += 1
        col += 3

        while True:
            if row >= 0 and col < num_cols and (col, row) not in visited:
                yield utah(row, col)
            row += 2
            col -= 2
            if not (row < num_rows and col >= 0):
                break
        row += 3
        col += 1

        if not (row < num_rows or col < num_cols):
            break


def bit_matrix_from_codewords(codewords, width, height):
    """Returns matrix (list of rows, -1 = not set) or None if codewords don't fit."""
    res = [[-1] * width for _ in range(height)]
    groups = list(visit_matrix(height, width))
    cw = list(codewords)
    if len(cw) != len(groups):
        return None
    for group, value in zip(groups, cw):
        for bit, (r, c) in enumerate(group):
            res[r][c] = 1 if (value & (1 << (7 - bit))) else 0
    if res[height - 1][width - 1] < 0:
        res[height - 1][width - 1] = 1
        res[height - 2][width - 2] = 1
    return res


def codewords_from_bit_matrix(matrix, si):
    """matrix: full symbol matrix (rows x cols). Returns list of codewords."""
    data_w, data_h = si.data_w, si.data_h
    # ExtractDataBits: ix = x + 1 + (x // block_w) * 2
    bits = [[matrix[y + 1 + (y // si.block_h) * 2][x + 1 + (x // si.block_w) * 2] for x in range(data_w)]
            for y in range(data_h)]
    out = []
    for group in visit_matrix(data_h, data_w):
        v = 0
        for (r, c) in group:
            v = (v << 1) | (1 if bits[r][c] else 0)
        out.append(v)
    return out


# ------------------------------------------------------------------- rendering
def encode_low_level(placement_matrix, si):
    """placement_matrix: data-region matrix (data_h x data_w). Returns full symbol matrix."""
    matrix = [[0] * si.width for _ in range(si.height)]
    matrix_y = 0
    for y in range(si.data_h):
        if (y % si.block_h) == 0:
            for x in range(si.width):
                matrix[matrix_y][x] = 1 if (x % 2) == 0 else 0
            matrix_y += 1
        matrix_x = 0
        for x in range(si.data_w):
            if (x % si.block_w) == 0:
                matrix[matrix_y][matrix_x] = 1
                matrix_x += 1
            matrix[matrix_y][matrix_x] = 1 if placement_matrix[y][x] == 1 else 0
            matrix_x += 1
            if (x % si.block_w) == si.block_w - 1:
                matrix[matrix_y][matrix_x] = 1 if (y % 2) == 0 else 0
                matrix_x += 1
        matrix_y += 1
        if (y % si.block_h) == si.block_h - 1:
            for x in range(si.width):
                matrix[matrix_y][x] = 1
            matrix_y += 1
    return matrix


def build_symbol(data_codewords, si):
    """Full symbol matrix for given data codewords at given symbol size."""
    data = list(data_codewords)
    assert len(data) <= si.data_capacity
    data += [129] * (si.data_capacity - len(data))
    stream = encode_ecc200(data, si)
    pm = bit_matrix_from_codewords(stream, si.data_w, si.data_h)
    assert pm is not None, "codeword count mismatch"
    return encode_low_level(pm, si)
