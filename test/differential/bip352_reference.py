#!/usr/bin/env python3
"""Драйвер эталонной реализации BIP-352 для дифференциальной сверки.

Вся криптография здесь — код из репозитория BIPs (secp256k1lab, bech32m):
арифметика на кривой, теговые хэши, сериализация, кодирование адреса.
Наш JS не участвует. Сам алгоритм повторяет reference.py дословно, из него
убраны только asserts тестовой обвязки, сверяющиеся с заранее известными
ожиданиями (они делают функции невызываемыми вне прогона по векторам).

Читает сценарии из файла-аргумента, печатает результаты в stdout как JSON.
"""
import json
import sys
from pathlib import Path

REF = Path(sys.argv[2] if len(sys.argv) > 2 else Path.home() / ".av-tools" / "bip352ref")
sys.path.insert(0, str(REF))
sys.path.insert(0, str(REF / "secp256k1lab" / "src"))

from secp256k1lab.secp256k1 import G, GE, Scalar          # noqa: E402
from secp256k1lab.util import tagged_hash                  # noqa: E402
from bitcoin_utils import COutPoint, ser_uint32            # noqa: E402
from reference import (                                    # noqa: E402
    get_input_hash, encode_silent_payment_address,
    decode_silent_payment_address, generate_label,
)

K_MAX = 2323


def create_outputs(priv_keys, outpoints, recipients, hrp="tsp"):
    """reference.create_outputs без asserts тестовой обвязки."""
    negated = []
    for key_hex, is_xonly in priv_keys:
        k = Scalar.from_bytes_checked(bytes.fromhex(key_hex))
        if is_xonly and not (k * G).has_even_y():
            k = -k
        negated.append(k)
    a_sum = Scalar.sum(*negated)
    if a_sum == 0:
        return {"outputs": [], "reason": "a_sum == 0"}
    input_hash = Scalar.from_bytes_checked(get_input_hash(outpoints, a_sum * G))

    groups = {}
    for addr in recipients:
        B_scan, B_m = decode_silent_payment_address(addr, hrp=hrp)
        groups.setdefault(B_scan, []).append(B_m)
    if any(len(g) > K_MAX for g in groups.values()):
        return {"outputs": [], "reason": "K_max exceeded"}

    outputs, secrets = [], []
    for B_scan, B_ms in groups.items():
        ecdh = input_hash * a_sum * B_scan
        for k, B_m in enumerate(B_ms):
            t_k = Scalar.from_bytes_checked(
                tagged_hash("BIP0352/SharedSecret", ecdh.to_bytes_compressed() + ser_uint32(k)))
            outputs.append((B_m + t_k * G).to_bytes_xonly().hex())
            secrets.append(ecdh.to_bytes_compressed().hex())
    return {
        "outputs": outputs,
        "shared_secrets": secrets,
        "a_sum": a_sum.to_bytes().hex(),
        "A_sum": (a_sum * G).to_bytes_compressed().hex(),
        "input_hash": input_hash.to_bytes().hex(),
    }


def scanning(b_scan, B_spend, A_sum, input_hash, outputs_to_check, labels):
    """reference.scanning без asserts тестовой обвязки."""
    ih = Scalar.from_bytes_checked(input_hash)
    ecdh = ih * b_scan * A_sum
    k, wallet = 0, []
    todo = list(outputs_to_check)
    while True:
        if k == K_MAX:
            break
        t_k = Scalar.from_bytes_checked(
            tagged_hash("BIP0352/SharedSecret", ecdh.to_bytes_compressed() + ser_uint32(k)))
        P_k = B_spend + t_k * G
        hit = False
        for output in todo:
            out_ge = GE.from_bytes_xonly(bytes.fromhex(output))
            if P_k.to_bytes_xonly().hex() == output:
                wallet.append({"pub_key": output, "priv_key_tweak": t_k.to_bytes().hex()})
                todo.remove(output); k += 1; hit = True; break
            if labels:
                for cand in (out_ge - P_k, (-out_ge) - P_k):
                    key = cand.to_bytes_compressed().hex()
                    if key in labels:
                        P_km = P_k + cand
                        wallet.append({
                            "pub_key": P_km.to_bytes_xonly().hex(),
                            "priv_key_tweak": (t_k + Scalar.from_bytes_checked(
                                bytes.fromhex(labels[key]))).to_bytes().hex()})
                        todo.remove(output); k += 1; hit = True; break
                if hit:
                    break
        if not hit:
            break
    return wallet


def main():
    data = json.load(open(sys.argv[1], encoding="utf-8"))
    out = []
    for sc in data["scenarios"]:
        outpoints = [COutPoint(bytes.fromhex(i["txid"])[::-1], i["vout"]) for i in sc["inputs"]]
        priv = [(i["priv"], i["is_xonly"]) for i in sc["inputs"]]

        b_scan = Scalar.from_bytes_checked(bytes.fromhex(sc["receiver"]["b_scan"]))
        B_spend = Scalar.from_bytes_checked(bytes.fromhex(sc["receiver"]["b_spend"])) * G

        addresses = [encode_silent_payment_address(b_scan * G, B_spend, hrp="tsp")]
        label_map = {}
        for m in sc["receiver"]["labels"]:
            t = generate_label(b_scan, m)
            label_map[(t * G).to_bytes_compressed().hex()] = t.to_bytes().hex()
            addresses.append(encode_silent_payment_address(b_scan * G, B_spend + t * G, hrp="tsp"))

        made = create_outputs(priv, outpoints, sc["recipients"])
        found = []
        if made["outputs"]:
            A_sum = GE.from_bytes_compressed(bytes.fromhex(made["A_sum"]))
            found = scanning(b_scan, B_spend, A_sum, bytes.fromhex(made["input_hash"]),
                             made["outputs"] + sc.get("decoy_outputs", []), label_map)
        out.append({"id": sc["id"], "addresses": addresses,
                    "outputs": sorted(made["outputs"]),
                    "a_sum": made.get("a_sum"), "A_sum": made.get("A_sum"),
                    "input_hash": made.get("input_hash"),
                    "found": sorted(found, key=lambda x: x["pub_key"])})
    json.dump({"results": out}, sys.stdout)


if __name__ == "__main__":
    main()
