"""Convert AIwood MAGI-2 PyTorch ZIP VAEs (.pth/.pyt) into official Tela safetensors.

Only reads ZIP local headers and the pickle metadata stream (no torch import, no
unpickling). Tensor names and F32 shapes are preserved verbatim; raw storage bytes
are streamed into a standard safetensors container so that upstream Tela 0.6.4
(which has no .tmap / TELA_STUDIO_* support) can load them directly.
"""
import argparse
import json
import math
import os
import pickletools
import struct
import tempfile
import zipfile
from pathlib import Path

MARK, STORAGE, ORDERED, REBUILD = object(), object(), object(), object()
ALLOWED = {
    "collections OrderedDict": ORDERED,
    "torch FloatStorage": STORAGE,
    "torch._utils _rebuild_tensor_v2": REBUILD,
}


def parse_metadata(raw):
    stack, memo = [], {}

    def group():
        idx = len(stack) - 1
        while idx >= 0 and stack[idx] is not MARK:
            idx -= 1
        if idx < 0:
            raise ValueError("invalid metadata group")
        result = stack[idx + 1:]
        del stack[idx:]
        return result

    for opcode, val, _ in pickletools.genops(raw):
        op = opcode.name
        if op == "PROTO":
            if val != 2:
                raise ValueError("unsupported pickle protocol")
        elif op == "GLOBAL":
            stack.append(ALLOWED[val])
        elif op == "MARK":
            stack.append(MARK)
        elif op in ("BINPUT", "LONG_BINPUT"):
            memo[val] = stack[-1]
        elif op in ("BINGET", "LONG_BINGET"):
            stack.append(memo[val])
        elif op in ("BINUNICODE", "BININT", "BININT1", "BININT2"):
            stack.append(val)
        elif op == "EMPTY_DICT":
            stack.append({})
        elif op == "NEWFALSE":
            stack.append(False)
        elif op == "EMPTY_TUPLE":
            stack.append(())
        elif op == "TUPLE":
            stack.append(tuple(group()))
        elif op in ("TUPLE1", "TUPLE2", "TUPLE3"):
            size = int(op[-1])
            stack[-size:] = [tuple(stack[-size:])]
        elif op == "BINPERSID":
            tag, kind, key, _, size = stack.pop()
            if tag != "storage" or kind is not STORAGE or not key.isdecimal():
                raise ValueError("only raw float storage supported")
            stack.append((key, size))
        elif op == "REDUCE":
            args, tag = stack.pop(), stack.pop()
            if tag is ORDERED and args == ():
                stack.append({})
            elif tag is REBUILD:
                (key, capacity), offset, shape, stride, _, _ = args
                if len(shape) != len(stride) or not 1 <= len(shape) <= 8:
                    raise ValueError("invalid tensor rank")
                for i, d in enumerate(shape):
                    if type(d) is not int or d <= 0 or (d > 1 and stride[i] != math.prod(shape[i + 1:])):
                        raise ValueError("noncontiguous storage")
                if offset < 0 or offset + math.prod(shape) > capacity:
                    raise ValueError("invalid storage offset")
                stack.append((key, capacity, offset, shape))
            else:
                raise ValueError("unsupported reducer")
        elif op in ("SETITEM", "SETITEMS"):
            items = stack[-2:] if op == "SETITEM" else group()
            if op == "SETITEM":
                del stack[-2:]
            if len(items) % 2 or type(stack[-1]) is not dict:
                raise ValueError("invalid dictionary")
            for k, v in zip(items[::2], items[1::2]):
                if type(k) is not str or k in stack[-1]:
                    raise ValueError("invalid or repeated key")
                stack[-1][k] = v
        elif op == "BUILD":
            aux = stack.pop()
            if type(aux) is not dict or list(aux) != ["_metadata"]:
                raise ValueError("unsupported auxiliary metadata")
        elif op == "STOP" and len(stack) == 1 and isinstance(stack[0], dict):
            return stack[0]
        else:
            raise ValueError("unsupported metadata instruction " + op)
    raise ValueError("truncated metadata")


def convert(src: Path, dst: Path):
    if dst.resolve() == src.resolve():
        raise ValueError("source and destination must differ")
    with zipfile.ZipFile(src) as z:
        info, = [e for e in z.infolist() if e.filename.endswith("/data.pkl")]
        if info.file_size > 2 ** 20:
            raise ValueError("oversized metadata")
        prefix = info.filename[:-8]
        tensors = parse_metadata(z.read(info))
        storages = {}
        header = {}
        offset = 0
        keys = sorted(tensors)
        for name in keys:
            storage_key, capacity, storage_offset, shape = tensors[name]
            if storage_key not in storages:
                entry = z.getinfo(prefix + "data/" + storage_key)
                if entry.compress_type != zipfile.ZIP_STORED or entry.file_size != 4 * capacity:
                    raise ValueError("storage mismatch " + storage_key)
                with z.open(entry) as stream:
                    storages[storage_key] = stream.read()
            nbytes = 4 * math.prod(shape)
            start = 4 * storage_offset
            end = start + nbytes
            if len(storages[storage_key]) < end:
                raise ValueError("storage short read " + name)
            header[name] = {"dtype": "F32", "shape": list(shape), "data_offsets": [offset, offset + nbytes]}
            offset += nbytes
        encoded = json.dumps(header, separators=(",", ":")).encode("utf8")
        padded = encoded + b" " * ((-len(encoded)) % 8)
        tmp = None
        try:
            with tempfile.NamedTemporaryFile(dir=dst.parent, prefix=dst.name + ".", suffix=".tmp", delete=False) as out:
                tmp = Path(out.name)
                out.write(struct.pack("<Q", len(padded)))
                out.write(padded)
                for name in keys:
                    storage_key, _, storage_offset, shape = tensors[name]
                    start = 4 * storage_offset
                    out.write(storages[storage_key][start:start + 4 * math.prod(shape)])
            os.replace(tmp, dst)
            tmp = None
        finally:
            if tmp is not None:
                tmp.unlink(missing_ok=True)
    print(f"{src.name}: {len(keys)} F32 tensors, header={len(padded)}, data={offset}, total={8 + len(padded) + offset}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    convert(args.source, args.destination)


if __name__ == "__main__":
    main()
